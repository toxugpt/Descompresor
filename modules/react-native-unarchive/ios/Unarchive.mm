#import "Unarchive.h"
#import <UnrarKit/UnrarKit.h>

#include <atomic>
#include <cerrno>
#include <cmath>
#include <fcntl.h>
#include <sys/stat.h>
#include <cwchar>
#include <cstring>
#include <unistd.h>

namespace {

constexpr uint64_t MaxJSInteger = 9007199254740991ULL;
constexpr unsigned MaxDictionaryKiB = 128 * 1024;
constexpr unsigned MaxEntries = 4096;

struct ExtractState {
  std::atomic_bool *cancelled;
  uint64_t limit;
  NSData *password;
  bool askedForPassword = false;
  bool passwordError = false;
  bool writeFailed = false;
  uint64_t total = 0;
  uint64_t expected = 0;
  uint64_t written = 0;
  int descriptor = -1;
};

int CALLBACK receiveRarData(UINT message, LPARAM userData, LPARAM data, LPARAM length) {
  auto &state = *reinterpret_cast<ExtractState *>(userData);
  if (state.cancelled->load()) return -1;
  if (message == UCM_NEEDPASSWORDW || message == UCM_NEEDPASSWORD) {
    state.askedForPassword = true;
    if (message != UCM_NEEDPASSWORDW || !state.password.length || length <= 0 ||
        state.password.length / sizeof(wchar_t) >= static_cast<uint64_t>(length)) return -1;
    auto *destination = reinterpret_cast<wchar_t *>(data);
    memcpy(destination, state.password.bytes, state.password.length);
    destination[state.password.length / sizeof(wchar_t)] = L'\0';
    return 0;
  }
  if (message != UCM_PROCESSDATA || length < 0 || state.descriptor < 0) return -1;
  uint64_t size = static_cast<uint64_t>(length);
  if (size > state.expected - state.written || size > state.limit - state.total) {
    state.writeFailed = true;
    return -1;
  }

  auto *buffer = reinterpret_cast<const char *>(data);
  while (length > 0) {
    auto written = write(state.descriptor, buffer, length);
    if (written < 0 && errno == EINTR) continue;
    if (written <= 0) {
      state.writeFailed = true;
      return -1;
    }
    buffer += written;
    length -= written;
  }
  state.written += size;
  state.total += size;
  return 0;
}

NSString *entryName(const RARHeaderDataEx &header) {
  size_t length = wcsnlen(header.FileNameW, sizeof(header.FileNameW) / sizeof(wchar_t));
  if (length != 0) {
    return [[NSString alloc] initWithBytes:header.FileNameW
                                  length:length * sizeof(wchar_t)
                                encoding:NSUTF32LittleEndianStringEncoding];
  }
  return [[NSString alloc] initWithBytes:header.FileName
                                length:strnlen(header.FileName, sizeof(header.FileName))
                              encoding:NSUTF8StringEncoding];
}

NSString *destinationForEntry(NSString *root, NSString *name, BOOL directory,
                              NSMutableDictionary<NSString *, NSArray *> *paths) {
  if (!name.length) return nil;
  NSString *path = [name stringByReplacingOccurrencesOfString:@"\\" withString:@"/"];
  if (directory && [path hasSuffix:@"/"]) path = [path substringToIndex:path.length - 1];
  NSArray<NSString *> *parts = [path componentsSeparatedByString:@"/"];
  if (parts.count > 24 || [path lengthOfBytesUsingEncoding:NSUTF8StringEncoding] > 1024) return nil;
  NSMutableCharacterSet *invalid = [[NSCharacterSet controlCharacterSet] mutableCopy];
  [invalid addCharactersInString:@"<>:\"|?*"];
  NSLocale *locale = [[NSLocale alloc] initWithLocaleIdentifier:@"en_US_POSIX"];
  NSString *key = @"";
  NSString *destination = root;
  for (NSUInteger index = 0; index < parts.count; index++) {
    NSString *part = parts[index];
    if (!part.length || [part hasSuffix:@"."] || [part hasSuffix:@" "] ||
        [part rangeOfCharacterFromSet:invalid].location != NSNotFound ||
        [part lengthOfBytesUsingEncoding:NSUTF8StringEncoding] > 255) return nil;

    NSString *normalized = [part precomposedStringWithCanonicalMapping];
    normalized = [[normalized uppercaseStringWithLocale:locale] lowercaseStringWithLocale:locale];
    key = [key stringByAppendingFormat:@"/%@", normalized];
    BOOL isExplicit = index == parts.count - 1;
    BOOL isDirectory = !isExplicit || directory;
    NSArray *previous = paths[key];
    if (previous && (![previous[0] isEqualToString:part] || [previous[1] boolValue] != isDirectory ||
                     ([previous[2] boolValue] && isExplicit))) return nil;
    paths[key] = @[part, @(isDirectory), @(isExplicit || [previous[2] boolValue])];
    if (paths.count > MaxEntries * 2) return nil;
    destination = [destination stringByAppendingPathComponent:part];
  }
  NSString *resolved = [destination stringByResolvingSymlinksInPath];
  return [resolved hasPrefix:[root stringByAppendingString:@"/"]] ? destination : nil;
}

NSNumber *extractRar(NSString *source, NSString *output, ExtractState &state, NSString **message) {
  NSMutableData *archiveName = [[source dataUsingEncoding:NSUTF8StringEncoding] mutableCopy];
  // The UnRAR API takes a mutable, null-terminated filename.
  const char terminator = 0;
  [archiveName appendBytes:&terminator length:1];
  RAROpenArchiveDataEx options = {};
  options.ArcName = static_cast<char *>(archiveName.mutableBytes);
  options.OpenMode = RAR_OM_EXTRACT;
  options.Callback = receiveRarData;
  options.UserData = reinterpret_cast<LPARAM>(&state);
  auto archive = RAROpenArchiveEx(&options);
  if (!archive || options.OpenResult != ERAR_SUCCESS || (options.Flags & ROADF_VOLUME)) {
    if (archive) RARCloseArchive(archive);
    state.passwordError = options.OpenResult == ERAR_BAD_PASSWORD || options.OpenResult == ERAR_MISSING_PASSWORD ||
      (state.askedForPassword && options.OpenResult != ERAR_SUCCESS);
    *message = @"El RAR no se puede abrir o tiene varios volúmenes.";
    return nil;
  }

  NSFileManager *manager = NSFileManager.defaultManager;
  auto paths = [NSMutableDictionary<NSString *, NSArray *> dictionary];
  unsigned entries = 0;
  unsigned files = 0;
  while (!state.cancelled->load()) {
    @autoreleasepool {
      RARHeaderDataEx header = {};
      int result = RARReadHeaderEx(archive, &header);
      if (result == ERAR_END_ARCHIVE) {
        RARCloseArchive(archive);
        return @(files);
      }
      if (result != ERAR_SUCCESS || ++entries > MaxEntries) {
        state.passwordError = result == ERAR_BAD_PASSWORD || result == ERAR_MISSING_PASSWORD;
        *message = @"El índice del RAR está dañado o tiene demasiadas entradas.";
        break;
      }
      BOOL directory = (header.Flags & RHDF_DIRECTORY) != 0;
      BOOL encrypted = (header.Flags & RHDF_ENCRYPTED) != 0;
      if (encrypted && !state.password.length) {
        state.passwordError = true;
        break;
      }
      // RAR4 may record a Unix link as a file mode rather than a redirection.
      unsigned type = header.HostOS == 3 ? header.FileAttr & 0170000 : 0;
      if ((header.Flags & (RHDF_SPLITBEFORE | RHDF_SPLITAFTER)) ||
          header.RedirType || (type && type != (directory ? 0040000 : 0100000)) ||
          header.DictSize > MaxDictionaryKiB) {
        *message = @"El RAR contiene enlaces, archivos especiales o un diccionario demasiado grande.";
        break;
      }
      NSString *destination = destinationForEntry(output, entryName(header), directory, paths);
      if (!destination) {
        *message = @"El RAR contiene rutas no admitidas o duplicadas.";
        break;
      }
      NSString *parent = directory ? destination : [destination stringByDeletingLastPathComponent];
      if (![manager createDirectoryAtPath:parent withIntermediateDirectories:YES attributes:nil error:nullptr]) {
        *message = @"No se pudo crear una carpeta del RAR.";
        break;
      }
      if (directory) {
        if (RARProcessFile(archive, RAR_SKIP, nullptr, nullptr) == ERAR_SUCCESS) continue;
        *message = @"El RAR contiene una carpeta dañada.";
        break;
      }

      state.expected = (static_cast<uint64_t>(header.UnpSizeHigh) << 32) | header.UnpSize;
      state.written = 0;
      if (state.expected > state.limit - state.total) {
        *message = @"La extracción supera el límite de espacio disponible.";
        break;
      }
      state.descriptor = open(destination.fileSystemRepresentation, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0600);
      if (state.descriptor < 0) {
        *message = @"No se pudo crear un archivo del RAR.";
        break;
      }
      // Test mode streams and verifies the entry without letting UnRAR resolve an output path.
      result = RARProcessFile(archive, RAR_TEST, nullptr, nullptr);
      int closeResult = close(state.descriptor);
      state.descriptor = -1;
      if (result != ERAR_SUCCESS || closeResult != 0 || state.written != state.expected) {
        state.passwordError = !state.writeFailed && closeResult == 0 &&
          (result == ERAR_BAD_PASSWORD || result == ERAR_MISSING_PASSWORD || (encrypted && result == ERAR_BAD_DATA));
        *message = @"Una entrada RAR está dañada, incompleta o excede el límite.";
        break;
      }
      files++;
    }
  }
  RARCloseArchive(archive);
  return nil;
}

} // namespace

@implementation Unarchive {
  std::atomic_bool _active;
  std::atomic_bool _cancelled;
}

RCT_EXPORT_MODULE(Unarchive)

- (instancetype)init {
  if ((self = [super init])) {
    _active.store(false);
    _cancelled.store(false);
  }
  return self;
}

- (void)unarchive:(NSString *)archivePath
       outputPath:(NSString *)outputPath
     maximumBytes:(double)maximumBytes
         password:(NSString *)password
          resolve:(RCTPromiseResolveBlock)resolve
           reject:(RCTPromiseRejectBlock)reject {
  bool idle = false;
  if (!_active.compare_exchange_strong(idle, true)) {
    reject(@"RAR_BUSY", @"Ya hay una extracción RAR en curso.", nil);
    return;
  }
  _cancelled.store(false);
  dispatch_async(dispatch_get_global_queue(QOS_CLASS_UTILITY, 0), ^{
    @autoreleasepool {
      NSFileManager *manager = NSFileManager.defaultManager;
      NSString *cache = [[NSSearchPathForDirectoriesInDomains(NSCachesDirectory, NSUserDomainMask, YES)
                          firstObject] stringByResolvingSymlinksInPath];
      NSString *source = [archivePath stringByResolvingSymlinksInPath];
      NSString *staging = [[outputPath stringByDeletingLastPathComponent] stringByResolvingSymlinksInPath];
      NSString *output = [staging stringByAppendingPathComponent:@"resultado"];
      NSString *message = @"No se pudo extraer el archivo RAR.";
      NSNumber *count = nil;
      NSData *passwordBytes = [password dataUsingEncoding:NSUTF32LittleEndianStringEncoding];
      BOOL passwordError = NO;
      NSDictionary *attributes = [manager attributesOfItemAtPath:source error:nullptr];
      uint64_t inputSize = [attributes[NSFileSize] unsignedLongLongValue];
      NSRange stageMatch = [staging.lastPathComponent rangeOfString:@"^descompresor-[0-9a-f-]{36}$"
                                                           options:NSRegularExpressionSearch];
      if (password.length > 127 ||
          [password rangeOfCharacterFromSet:[NSCharacterSet characterSetWithRange:NSMakeRange(0, 1)]].location != NSNotFound) {
        message = @"La contraseña contiene caracteres no admitidos o es demasiado larga.";
      } else if (![source hasPrefix:[cache stringByAppendingString:@"/DocumentPicker/"]] ||
          ![attributes[NSFileType] isEqualToString:NSFileTypeRegular] || !inputSize || inputSize > MaxJSInteger ||
          ![[staging stringByDeletingLastPathComponent] isEqualToString:cache] || stageMatch.location == NSNotFound ||
          ![outputPath.lastPathComponent isEqualToString:@"resultado"] ||
          !(maximumBytes >= 1 && maximumBytes <= MaxJSInteger && std::trunc(maximumBytes) == maximumBytes) ||
          mkdir(output.fileSystemRepresentation, 0700) != 0) {
        message = @"No se pudo reservar una carpeta temporal para el RAR.";
      } else {
        ExtractState state{&self->_cancelled, static_cast<uint64_t>(maximumBytes), passwordBytes};
        count = extractRar(source, output, state, &message);
        passwordError = state.passwordError;
      }
      bool cancelled = self->_cancelled.load();
      self->_active.store(false);
      if (cancelled) reject(@"RAR_CANCELLED", @"Extracción cancelada.", nil);
      else if (count) resolve(count);
      else if (passwordError) {
        if (password.length) reject(@"RAR_WRONG_PASSWORD", @"La contraseña del RAR es incorrecta.", nil);
        else reject(@"RAR_PASSWORD_REQUIRED", @"El RAR necesita una contraseña.", nil);
      }
      else reject(@"RAR_ERROR", message, nil);
    }
  });
}

- (void)cancelUnarchive:(RCTPromiseResolveBlock)resolve reject:(RCTPromiseRejectBlock)reject {
  _cancelled.store(true);
  resolve(nil);
}

- (std::shared_ptr<facebook::react::TurboModule>)getTurboModule:
    (const facebook::react::ObjCTurboModule::InitParams &)params {
  return std::make_shared<facebook::react::NativeUnarchiveSpecJSI>(params);
}
@end
