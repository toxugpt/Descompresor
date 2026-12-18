#import "Unarchive.h"
#import "PreviewArchiveSource.h"
#import <BackgroundTasks/BackgroundTasks.h>
#import <UIKit/UIKit.h>
#import <UnrarKit/UnrarKit.h>

#include <algorithm>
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
constexpr unsigned MaxEntries = 262144;
constexpr NSUInteger MaxIndexPathBytes = 32 * 1024 * 1024;
constexpr uint64_t MaxTextPrefix = 1024 * 1024;

struct ExtractState {
  std::atomic_bool *cancelled;
  std::atomic_bool *expired;
  std::atomic<uint64_t> *progress;
  std::atomic<unsigned> *completed;
  uint64_t limit;
  NSData *password;
  void (^setEntryName)(NSString *) = nil;
  uint64_t prefixBytes = 0;
  bool prefixReached = false;
  bool verifyEntireEntry = false;
  bool askedForPassword = false;
  bool passwordError = false;
  bool writeFailed = false;
  bool verifyOnly = false;
  uint64_t total = 0;
  uint64_t expected = 0;
  uint64_t written = 0;
  uint64_t stored = 0;
  int descriptor = -1;
};

int CALLBACK receiveRarData(UINT message, LPARAM userData, LPARAM data, LPARAM length) {
  auto &state = *reinterpret_cast<ExtractState *>(userData);
  if (state.cancelled->load() || state.expired->load()) return -1;
  if (message == UCM_NEEDPASSWORDW || message == UCM_NEEDPASSWORD) {
    state.askedForPassword = true;
    if (message != UCM_NEEDPASSWORDW || !state.password.length || length <= 0 ||
        state.password.length / sizeof(wchar_t) >= static_cast<uint64_t>(length)) return -1;
    auto *destination = reinterpret_cast<wchar_t *>(data);
    memcpy(destination, state.password.bytes, state.password.length);
    destination[state.password.length / sizeof(wchar_t)] = L'\0';
    return 0;
  }
  if (message != UCM_PROCESSDATA || length < 0 || (!state.verifyOnly && state.descriptor < 0)) return -1;
  uint64_t size = static_cast<uint64_t>(length);
  uint64_t toStore = state.prefixBytes ? std::min(size, state.prefixBytes - state.stored) : size;
  if (size > state.expected - state.written || toStore > state.limit - state.total) {
    state.writeFailed = true;
    return -1;
  }

  auto *buffer = reinterpret_cast<const char *>(data);
  length = state.verifyOnly ? 0 : static_cast<LPARAM>(toStore);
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
  state.stored += toStore;
  state.total += toStore;
  state.progress->store(state.total);
  if (!state.verifyEntireEntry && state.prefixBytes && state.stored == state.prefixBytes) {
    state.prefixReached = true;
    return -1;
  }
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

struct RarPaths {
  NSMutableDictionary<NSString *, NSArray *> *records = [NSMutableDictionary dictionary];
  NSUInteger keyBytes = 0;
  NSMutableCharacterSet *invalid = [[NSCharacterSet controlCharacterSet] mutableCopy];
  NSLocale *locale = [[NSLocale alloc] initWithLocaleIdentifier:@"en_US_POSIX"];

  RarPaths() { [invalid addCharactersInString:@"<>:\"|?*"]; }
};

struct RarSummary {
  uint64_t total = 0;
  unsigned entries = 0;
};

NSString *validatedEntryPath(NSString *name, BOOL directory, RarPaths &paths, NSString **message) {
  if (!name.length) return nil;
  NSString *path = [name stringByReplacingOccurrencesOfString:@"\\" withString:@"/"];
  if (directory && [path hasSuffix:@"/"]) path = [path substringToIndex:path.length - 1];
  NSArray<NSString *> *parts = [path componentsSeparatedByString:@"/"];
  if (parts.count > 24 || [path lengthOfBytesUsingEncoding:NSUTF8StringEncoding] > 1024) return nil;
  NSString *key = @"";
  for (NSUInteger index = 0; index < parts.count; index++) {
    NSString *part = parts[index];
    if (!part.length || [part hasSuffix:@"."] || [part hasSuffix:@" "] ||
        [part rangeOfCharacterFromSet:paths.invalid].location != NSNotFound ||
        [part lengthOfBytesUsingEncoding:NSUTF8StringEncoding] > 255) return nil;

    NSString *normalized = [part precomposedStringWithCanonicalMapping];
    normalized = [[normalized uppercaseStringWithLocale:paths.locale] lowercaseStringWithLocale:paths.locale];
    key = [key stringByAppendingFormat:@"/%@", normalized];
    BOOL isExplicit = index == parts.count - 1;
    BOOL isDirectory = !isExplicit || directory;
    NSArray *previous = paths.records[key];
    if (previous && (![previous[0] isEqualToString:part] || [previous[1] boolValue] != isDirectory ||
                     ([previous[2] boolValue] && isExplicit))) return nil;
    if (!previous) {
      paths.keyBytes += key.length * sizeof(unichar);
      if (paths.records.count >= MaxEntries * 2 || paths.keyBytes > MaxIndexPathBytes) {
        *message = @"Las rutas del RAR superan el espacio disponible para su índice.";
        return nil;
      }
    }
    if (!previous || isExplicit) paths.records[key] = @[part, @(isDirectory), @(isExplicit)];
  }
  return path;
}

NSNumber *processRar(NSString *source, NSString *output, NSString *visible, NSInteger selected,
                     NSMutableArray *listing, RarSummary *summary, ExtractState &state, NSString **message) {
  NSMutableData *archiveName = [[source dataUsingEncoding:NSUTF8StringEncoding] mutableCopy];
  // The UnRAR API takes a mutable, null-terminated filename.
  const char terminator = 0;
  [archiveName appendBytes:&terminator length:1];
  RAROpenArchiveDataEx options = {};
  options.ArcName = static_cast<char *>(archiveName.mutableBytes);
  const bool indexOnly = listing || summary;
  options.OpenMode = indexOnly ? RAR_OM_LIST : RAR_OM_EXTRACT;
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

  const BOOL solid = (options.Flags & ROADF_SOLID) != 0;
  NSFileManager *manager = NSFileManager.defaultManager;
  RarPaths paths;
  unsigned entries = 0;
  unsigned files = 0;
  while (!state.cancelled->load() && !state.expired->load()) {
    @autoreleasepool {
      RARHeaderDataEx header = {};
      int result = RARReadHeaderEx(archive, &header);
      if (result == ERAR_END_ARCHIVE) {
        RARCloseArchive(archive);
        if (selected >= 0 && files != 1) {
          *message = @"No se encontró el archivo en el RAR.";
          return nil;
        }
        return @(files);
      }
      if (result != ERAR_SUCCESS) {
        state.passwordError = result == ERAR_BAD_PASSWORD || result == ERAR_MISSING_PASSWORD;
        *message = @"El índice del RAR está dañado o incompleto.";
        break;
      }
      if (++entries > MaxEntries) {
        *message = @"El RAR supera el máximo de 262.144 entradas admitidas.";
        break;
      }
      BOOL directory = (header.Flags & RHDF_DIRECTORY) != 0;
      BOOL encrypted = (header.Flags & RHDF_ENCRYPTED) != 0;
      // RAR4 may record a Unix link as a file mode rather than a redirection.
      unsigned type = header.HostOS == 3 ? header.FileAttr & 0170000 : 0;
      if ((header.Flags & (RHDF_SPLITBEFORE | RHDF_SPLITAFTER)) ||
          header.RedirType || (type && type != (directory ? 0040000 : 0100000)) ||
          (!listing && (selected < 0 || selected == entries - 1) && header.DictSize > MaxDictionaryKiB)) {
        *message = @"El RAR contiene enlaces, archivos especiales o un diccionario demasiado grande.";
        break;
      }
      *message = @"El RAR contiene rutas no admitidas o duplicadas.";
      NSString *relative = validatedEntryPath(entryName(header), directory, paths, message);
      if (!relative) break;
      const uint64_t size = directory ? 0 : (static_cast<uint64_t>(header.UnpSizeHigh) << 32) | header.UnpSize;
      if (size > MaxJSInteger) {
        *message = @"Una entrada del RAR tiene un tamaño inválido.";
        break;
      }
      if (summary) {
        if (encrypted && !directory && !state.password.length) {
          state.passwordError = true;
          break;
        }
        if (size > MaxJSInteger - summary->total) {
          *message = @"El tamaño total del RAR no se puede representar.";
          break;
        }
        summary->total += size;
        summary->entries++;
      } else if (listing) {
        [listing addObject:@{@"id": @(entries - 1), @"name": relative, @"directory": @(directory),
                             @"size": @(size), @"encrypted": @(encrypted), @"solid": @(solid)}];
      }
      if (indexOnly || (selected >= 0 && selected != entries - 1)) {
        int skipped = RARProcessFile(archive, RAR_SKIP, nullptr, nullptr);
        if (skipped == ERAR_SUCCESS) continue;
        state.passwordError = skipped == ERAR_BAD_PASSWORD || skipped == ERAR_MISSING_PASSWORD;
        *message = @"No se pudo leer el índice del RAR.";
        break;
      }
      if (state.verifyOnly && selected >= 0 && (directory || !encrypted)) {
        *message = @"No se encontró la entrada cifrada del RAR.";
        break;
      }
      if (encrypted && !state.password.length) {
        state.passwordError = true;
        break;
      }
      if (state.setEntryName) state.setEntryName(relative);
      NSString *destination = output ? [output stringByAppendingPathComponent:relative] : nil;
      if (!state.verifyOnly &&
          ![[destination stringByResolvingSymlinksInPath] hasPrefix:[output stringByAppendingString:@"/"]]) {
        *message = @"El destino del RAR sale de la carpeta de extracción.";
        break;
      }
      NSString *published = visible ? [visible stringByAppendingPathComponent:relative] : nil;
      if (published && ![[published stringByResolvingSymlinksInPath] isEqualToString:published]) {
        *message = @"La carpeta visible contiene una ruta no admitida.";
        break;
      }
      NSString *parent = directory ? (published ?: destination) : [destination stringByDeletingLastPathComponent];
      if (!state.verifyOnly && ![manager createDirectoryAtPath:parent withIntermediateDirectories:YES attributes:nil error:nullptr]) {
        *message = @"No se pudo crear una carpeta del RAR.";
        break;
      }
      if (directory) {
        if (RARProcessFile(archive, RAR_SKIP, nullptr, nullptr) == ERAR_SUCCESS) {
          state.completed->fetch_add(1);
          continue;
        }
        *message = @"El RAR contiene una carpeta dañada.";
        break;
      }

      state.expected = size;
      if (state.prefixBytes >= size) state.prefixBytes = 0;
      state.written = 0;
      state.stored = 0;
      // A protected entry must reach the checksum even when only a prefix is kept.
      state.verifyEntireEntry = encrypted;
      if ((state.prefixBytes ? state.prefixBytes : state.expected) > state.limit - state.total) {
        *message = @"La extracción supera el límite de espacio disponible.";
        break;
      }
      if (!state.verifyOnly) {
        state.descriptor = open(destination.fileSystemRepresentation, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0600);
        if (state.descriptor < 0) {
          *message = @"No se pudo crear un archivo del RAR.";
          break;
        }
      }
      // Test mode streams and verifies the entry without letting UnRAR resolve an output path.
      result = RARProcessFile(archive, RAR_TEST, nullptr, nullptr);
      int closeResult = state.verifyOnly ? 0 : close(state.descriptor);
      state.descriptor = -1;
      if (state.prefixReached && closeResult == 0 && !state.cancelled->load()) {
        RARCloseArchive(archive);
        return @1;
      }
      if (result != ERAR_SUCCESS || closeResult != 0 || state.written != state.expected) {
        state.passwordError = !state.writeFailed && closeResult == 0 &&
          (result == ERAR_BAD_PASSWORD || result == ERAR_MISSING_PASSWORD || (encrypted && result == ERAR_BAD_DATA));
        *message = @"Una entrada RAR está dañada, incompleta o excede el límite.";
        break;
      }
      if (published && (![manager createDirectoryAtPath:[published stringByDeletingLastPathComponent]
                                                       withIntermediateDirectories:YES attributes:nil error:nullptr] ||
                        ![manager moveItemAtPath:destination toPath:published error:nullptr])) {
        *message = @"No se pudo publicar el archivo verificado.";
        break;
      }
      files++;
      state.completed->fetch_add(1);
      if (selected >= 0) {
        RARCloseArchive(archive);
        return @1;
      }
    }
  }
  RARCloseArchive(archive);
  return nil;
}

NSURL *vaultURL(void) {
  NSURL *support = [NSFileManager.defaultManager URLsForDirectory:NSApplicationSupportDirectory
                                                       inDomains:NSUserDomainMask].firstObject;
  return [support URLByAppendingPathComponent:@"DescompresorVault" isDirectory:YES];
}

} // namespace

@interface Unarchive ()
@property (atomic, copy) NSString *currentEntryName;
@end

@implementation Unarchive {
  std::atomic_bool _active;
  std::atomic_bool _cancelled;
  std::atomic_bool _expired;
  std::atomic<uint64_t> _progress;
  std::atomic<unsigned> _completed;
  UIBackgroundTaskIdentifier _backgroundToken;
  NSString *_requestIdentifier;
  BGTask *_continuedTask;
  dispatch_source_t _progressTimer;
  PreviewArchiveSource *_previewSource;
}

RCT_EXPORT_MODULE(Unarchive)

- (instancetype)init {
  if ((self = [super init])) {
    _active.store(false);
    _cancelled.store(false);
    _expired.store(false);
    _progress.store(0);
    _completed.store(0);
    _backgroundToken = UIBackgroundTaskInvalid;
    _previewSource = [[PreviewArchiveSource alloc] init];
  }
  return self;
}

- (void)runArchive:(NSString *)archivePath
          outputPath:(NSString *)outputPath
        maximumBytes:(double)maximumBytes
            password:(NSString *)password
          entryIndex:(double)entryIndex
         visiblePath:(NSString *)visiblePath
        prefixBytes:(double)prefixBytes
         verifyOnly:(BOOL)verifyOnly
          summarize:(BOOL)summarize
             resolve:(RCTPromiseResolveBlock)resolve
              reject:(RCTPromiseRejectBlock)reject {
  bool idle = false;
  if (!_active.compare_exchange_strong(idle, true)) {
    reject(@"RAR_BUSY", @"Ya hay una operación RAR en curso.", nil);
    return;
  }
  _cancelled.store(false);
  _progress.store(0);
  _completed.store(0);
  self.currentEntryName = @"";
  dispatch_async(dispatch_get_global_queue(QOS_CLASS_UTILITY, 0), ^{
    @autoreleasepool {
      NSFileManager *manager = NSFileManager.defaultManager;
      NSString *cache = [[NSSearchPathForDirectoriesInDomains(NSCachesDirectory, NSUserDomainMask, YES)
                          firstObject] stringByResolvingSymlinksInPath];
      BOOL directPreview = [archivePath isEqualToString:@"preview-session"];
      NSURL *selectedURL = directPreview ? self->_previewSource.fileURL : nil;
      NSString *source = [(directPreview ? selectedURL.path : archivePath) stringByResolvingSymlinksInPath];
      NSString *message = @"No se pudo procesar el archivo RAR.";
      id value = nil;
      NSData *passwordBytes = [password dataUsingEncoding:NSUTF32LittleEndianStringEncoding];
      BOOL passwordError = NO;
      NSDictionary *attributes = source ? [manager attributesOfItemAtPath:source error:nullptr] : nil;
      uint64_t inputSize = [attributes[NSFileSize] unsignedLongLongValue];
      if (password.length > 127 ||
          [password rangeOfCharacterFromSet:[NSCharacterSet characterSetWithRange:NSMakeRange(0, 1)]].location != NSNotFound) {
        message = @"La contraseña contiene caracteres no admitidos o es demasiado larga.";
      } else if ((!directPreview && ![source hasPrefix:[cache stringByAppendingString:@"/DocumentPicker/"]]) ||
          (directPreview && !selectedURL) ||
          ![attributes[NSFileType] isEqualToString:NSFileTypeRegular] || !inputSize || inputSize > MaxJSInteger) {
        message = @"Se necesita una copia local válida del archivo RAR.";
      } else if (!outputPath) {
        auto listing = verifyOnly || summarize ? nil : [NSMutableArray array];
        RarSummary summary;
        ExtractState state{&self->_cancelled, &self->_expired, &self->_progress, &self->_completed, MaxJSInteger, passwordBytes};
        state.verifyOnly = verifyOnly;
        NSNumber *processed = processRar(source, nil, nil, static_cast<NSInteger>(entryIndex), listing,
                                        summarize ? &summary : nullptr, state, &message);
        if (processed && (listing || summarize)) {
          id index = summarize ? @{@"entries": @(summary.entries), @"total": @(summary.total)} : (id)listing;
          NSData *data = [NSJSONSerialization dataWithJSONObject:index options:0 error:nullptr];
          value = [[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding];
        } else if (processed) {
          value = processed;
        }
        passwordError = state.passwordError;
      } else {
        NSString *staging = [[outputPath stringByDeletingLastPathComponent] stringByResolvingSymlinksInPath];
        NSString *output = [staging stringByAppendingPathComponent:@"resultado"];
        NSRange stageMatch = [staging.lastPathComponent rangeOfString:@"^descompresor-[0-9a-f-]{36}$"
                                                             options:NSRegularExpressionSearch];
        NSString *visible = visiblePath.length ? [visiblePath stringByResolvingSymlinksInPath] : nil;
        NSString *documents = [[NSSearchPathForDirectoriesInDomains(NSDocumentDirectory, NSUserDomainMask, YES)
                                  firstObject] stringByResolvingSymlinksInPath];
        NSString *root = [documents stringByAppendingPathComponent:@"Extracciones"];
        BOOL visibleDirectory = NO;
        BOOL visibleValid = !visible || ([[visible stringByDeletingLastPathComponent] isEqualToString:root] &&
          [visible.lastPathComponent rangeOfString:@"^En curso [0-9a-f-]{36}$"
                                           options:NSRegularExpressionSearch].location != NSNotFound &&
          [manager fileExistsAtPath:visible isDirectory:&visibleDirectory] && visibleDirectory);
        if (![[staging stringByDeletingLastPathComponent] isEqualToString:cache] || stageMatch.location == NSNotFound ||
            ![outputPath.lastPathComponent isEqualToString:@"resultado"] || !visibleValid ||
            !(maximumBytes >= 1 && maximumBytes <= MaxJSInteger && std::trunc(maximumBytes) == maximumBytes) ||
            !(entryIndex >= -1 && entryIndex < MaxEntries && std::trunc(entryIndex) == entryIndex) ||
            !(prefixBytes >= 0 && prefixBytes <= MaxTextPrefix && std::trunc(prefixBytes) == prefixBytes &&
              (prefixBytes == 0 || (entryIndex >= 0 && !visible))) ||
            mkdir(output.fileSystemRepresentation, 0700) != 0) {
          message = @"No se pudo reservar una carpeta de extracción para el RAR.";
        } else {
          ExtractState state{&self->_cancelled, &self->_expired, &self->_progress, &self->_completed,
            static_cast<uint64_t>(maximumBytes), passwordBytes, ^(NSString *name) { self.currentEntryName = name; }};
          state.prefixBytes = static_cast<uint64_t>(prefixBytes);
          value = processRar(source, output, visible, static_cast<NSInteger>(entryIndex), nil, nullptr, state, &message);
          passwordError = state.passwordError;
        }
      }
      bool cancelled = self->_cancelled.load() || self->_expired.load();
      self->_active.store(false);
      if (cancelled) reject(@"RAR_CANCELLED", @"Extracción cancelada.", nil);
      else if (value) resolve(value);
      else if (passwordError) {
        if (password.length) reject(@"RAR_WRONG_PASSWORD", @"La contraseña del RAR es incorrecta.", nil);
        else reject(@"RAR_PASSWORD_REQUIRED", @"El RAR necesita una contraseña.", nil);
      } else reject(@"RAR_ERROR", message, nil);
    }
  });
}

- (void)pickPreviewSource:(RCTPromiseResolveBlock)resolve reject:(RCTPromiseRejectBlock)reject {
  [_previewSource pick:resolve reject:reject];
}

- (void)openPreviewSource:(NSString *)uri resolve:(RCTPromiseResolveBlock)resolve reject:(RCTPromiseRejectBlock)reject {
  reject(@"PREVIEW_SOURCE", @"Usa el selector de archivos de iOS.", nil);
}

- (void)readPreviewSource:(double)offset length:(double)length
                  resolve:(RCTPromiseResolveBlock)resolve reject:(RCTPromiseRejectBlock)reject {
  [_previewSource readOffset:offset length:length resolve:resolve reject:reject];
}

- (void)closePreviewSource:(RCTPromiseResolveBlock)resolve reject:(RCTPromiseRejectBlock)reject {
  [_previewSource close:resolve];
}

- (void)inspect:(NSString *)archivePath password:(NSString *)password
        resolve:(RCTPromiseResolveBlock)resolve reject:(RCTPromiseRejectBlock)reject {
  [self runArchive:archivePath outputPath:nil maximumBytes:0 password:password entryIndex:-1
       visiblePath:nil prefixBytes:0 verifyOnly:NO summarize:NO resolve:resolve reject:reject];
}

- (void)summarizeRar:(NSString *)archivePath password:(NSString *)password
             resolve:(RCTPromiseResolveBlock)resolve reject:(RCTPromiseRejectBlock)reject {
  [self runArchive:archivePath outputPath:nil maximumBytes:0 password:password entryIndex:-1
       visiblePath:nil prefixBytes:0 verifyOnly:NO summarize:YES resolve:resolve reject:reject];
}

- (void)verifyRar:(NSString *)archivePath password:(NSString *)password
          resolve:(RCTPromiseResolveBlock)resolve reject:(RCTPromiseRejectBlock)reject {
  [self runArchive:archivePath outputPath:nil maximumBytes:0 password:password entryIndex:-1
       visiblePath:nil prefixBytes:0 verifyOnly:YES summarize:NO resolve:resolve reject:reject];
}

- (void)verifyRarEntry:(NSString *)archivePath password:(NSString *)password entryIndex:(double)entryIndex
               resolve:(RCTPromiseResolveBlock)resolve reject:(RCTPromiseRejectBlock)reject {
  if (!(entryIndex >= 0 && entryIndex < MaxEntries && std::trunc(entryIndex) == entryIndex)) {
    reject(@"RAR_ERROR", @"No se encontró la entrada cifrada del RAR.", nil);
    return;
  }
  [self runArchive:archivePath outputPath:nil maximumBytes:0 password:password entryIndex:entryIndex
       visiblePath:nil prefixBytes:0 verifyOnly:YES summarize:NO resolve:resolve reject:reject];
}

- (void)privateVaultPath:(RCTPromiseResolveBlock)resolve reject:(RCTPromiseRejectBlock)reject {
  NSURL *vault = vaultURL();
  NSError *error = nil;
  if (![NSFileManager.defaultManager createDirectoryAtURL:vault withIntermediateDirectories:YES
      attributes:@{NSFileProtectionKey: NSFileProtectionComplete} error:&error] ||
      ![vault setResourceValue:@YES forKey:NSURLIsExcludedFromBackupKey error:&error]) {
    reject(@"VAULT_PATH", @"No se pudo abrir la bóveda.", error);
    return;
  }
  resolve(vault.absoluteString);
}

- (void)protectVaultContents:(NSString *)path resolve:(RCTPromiseResolveBlock)resolve reject:(RCTPromiseRejectBlock)reject {
  NSString *root = [vaultURL().path stringByResolvingSymlinksInPath];
  NSString *folder = [path stringByResolvingSymlinksInPath];
  if (![[folder stringByDeletingLastPathComponent] isEqualToString:root] ||
      ![folder.lastPathComponent hasPrefix:@".en-curso-"]) {
    reject(@"VAULT_PATH", @"Carpeta temporal de la bóveda no válida.", nil);
    return;
  }
  dispatch_async(dispatch_get_global_queue(QOS_CLASS_UTILITY, 0), ^{
    NSFileManager *manager = NSFileManager.defaultManager;
    NSError *error = nil;
    NSDictionary *protection = @{NSFileProtectionKey: NSFileProtectionComplete};
    if (![manager setAttributes:protection ofItemAtPath:folder error:&error]) {
      reject(@"VAULT_PROTECTION", @"No se pudo proteger la bóveda.", error);
      return;
    }
    __block BOOL failed = NO;
    NSURL *url = [NSURL fileURLWithPath:folder isDirectory:YES];
    NSDirectoryEnumerator<NSURL *> *children = [manager enumeratorAtURL:url includingPropertiesForKeys:nil options:0
      errorHandler:^BOOL(__unused NSURL *failedURL, __unused NSError *enumerationError) { failed = YES; return NO; }];
    for (NSURL *child in children) {
      if (![manager setAttributes:protection ofItemAtPath:child.path error:&error]) {
        failed = YES;
        break;
      }
    }
    if (failed || !children) reject(@"VAULT_PROTECTION", @"No se pudieron proteger todos los archivos.", error);
    else resolve(nil);
  });
}

- (void)unarchive:(NSString *)archivePath outputPath:(NSString *)outputPath
     maximumBytes:(double)maximumBytes password:(NSString *)password entryIndex:(double)entryIndex
      visiblePath:(NSString *)visiblePath prefixBytes:(double)prefixBytes
          resolve:(RCTPromiseResolveBlock)resolve reject:(RCTPromiseRejectBlock)reject {
  [self runArchive:archivePath outputPath:outputPath maximumBytes:maximumBytes password:password entryIndex:entryIndex
       visiblePath:visiblePath prefixBytes:prefixBytes verifyOnly:NO summarize:NO resolve:resolve reject:reject];
}

- (void)extractionProgress:(RCTPromiseResolveBlock)resolve reject:(RCTPromiseRejectBlock)reject {
  NSDictionary *progress = @{@"written": @(_progress.load()), @"completed": @(_completed.load()),
                             @"name": self.currentEntryName ?: @"", @"expired": @(_expired.load())};
  NSData *data = [NSJSONSerialization dataWithJSONObject:progress options:0 error:nullptr];
  resolve([[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding]);
}

- (void)endShortBackgroundTime {
  if (_backgroundToken == UIBackgroundTaskInvalid) return;
  [UIApplication.sharedApplication endBackgroundTask:_backgroundToken];
  _backgroundToken = UIBackgroundTaskInvalid;
}

- (void)beginBackgroundExtraction:(double)totalBytes totalEntries:(double)totalEntries
                          resolve:(RCTPromiseResolveBlock)resolve reject:(RCTPromiseRejectBlock)reject {
  dispatch_async(dispatch_get_main_queue(), ^{
    self->_expired.store(false);
    __weak Unarchive *weakSelf = self;
    self->_backgroundToken = [UIApplication.sharedApplication beginBackgroundTaskWithName:@"Extracción de archivos"
        expirationHandler:^{ [weakSelf endShortBackgroundTime]; }];
#if __IPHONE_OS_VERSION_MAX_ALLOWED >= 260000
    if (@available(iOS 26.0, *)) {
      NSString *identifier = [NSString stringWithFormat:@"%@.extraccion.%@",
        NSBundle.mainBundle.bundleIdentifier, NSUUID.UUID.UUIDString];
      self->_requestIdentifier = identifier;
      BGTaskScheduler *scheduler = BGTaskScheduler.sharedScheduler;
      BOOL registered = [scheduler registerForTaskWithIdentifier:identifier usingQueue:dispatch_get_main_queue()
          launchHandler:^(__kindof BGTask *task) {
        Unarchive *module = weakSelf;
        if (!module || ![module->_requestIdentifier isEqualToString:identifier] ||
            ![task isKindOfClass:BGContinuedProcessingTask.class]) {
          [task setTaskCompletedWithSuccess:NO];
          return;
        }
        module->_continuedTask = task;
        BGContinuedProcessingTask *continued = (BGContinuedProcessingTask *)task;
        continued.progress.totalUnitCount = 100;
        if (totalEntries > 0) {
          module->_progressTimer = dispatch_source_create(DISPATCH_SOURCE_TYPE_TIMER, 0, 0, dispatch_get_main_queue());
          dispatch_source_set_timer(module->_progressTimer, DISPATCH_TIME_NOW, NSEC_PER_SEC, 100 * NSEC_PER_MSEC);
          dispatch_source_set_event_handler(module->_progressTimer, ^{
            Unarchive *current = weakSelf;
            if (!current) return;
            double fraction = totalBytes > 0 ? current->_progress.load() / totalBytes
              : current->_completed.load() / totalEntries;
            continued.progress.completedUnitCount = static_cast<int64_t>(std::fmin(99, fraction * 100));
          });
          dispatch_resume(module->_progressTimer);
        }
        task.expirationHandler = ^{
          Unarchive *current = weakSelf;
          if (current) current->_expired.store(true);
        };
        [module endShortBackgroundTime];
      }];
      if (registered) {
        BGContinuedProcessingTaskRequest *request = [[BGContinuedProcessingTaskRequest alloc]
          initWithIdentifier:identifier title:@"Descompresor" subtitle:@"Extrayendo archivos"];
        if (![scheduler submitTaskRequest:request error:nullptr]) self->_requestIdentifier = nil;
      } else {
        self->_requestIdentifier = nil;
      }
    }
#endif
    resolve(nil);
  });
}

- (void)endBackgroundExtraction:(BOOL)success resolve:(RCTPromiseResolveBlock)resolve reject:(RCTPromiseRejectBlock)reject {
  dispatch_async(dispatch_get_main_queue(), ^{
    [self endShortBackgroundTime];
    if (self->_progressTimer) {
      dispatch_source_cancel(self->_progressTimer);
      self->_progressTimer = nil;
    }
    if (self->_continuedTask) {
      self->_continuedTask.expirationHandler = nil;
      [self->_continuedTask setTaskCompletedWithSuccess:success && !self->_expired.load()];
      self->_continuedTask = nil;
    } else if (self->_requestIdentifier) {
      [BGTaskScheduler.sharedScheduler cancelTaskRequestWithIdentifier:self->_requestIdentifier];
    }
    self->_requestIdentifier = nil;
    self->_expired.store(false);
    resolve(nil);
  });
}

- (void)updateBackgroundProgress:(double)percent resolve:(RCTPromiseResolveBlock)resolve reject:(RCTPromiseRejectBlock)reject {
  dispatch_async(dispatch_get_main_queue(), ^{
#if __IPHONE_OS_VERSION_MAX_ALLOWED >= 260000
    if (@available(iOS 26.0, *)) {
      BGContinuedProcessingTask *task = (BGContinuedProcessingTask *)self->_continuedTask;
      if (task && std::isfinite(percent)) task.progress.completedUnitCount = static_cast<int64_t>(std::fmin(100, std::fmax(0, percent)));
    }
#endif
    resolve(nil);
  });
}

- (void)notifyFilesChanged:(RCTPromiseResolveBlock)resolve reject:(RCTPromiseRejectBlock)reject {
  resolve(nil);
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
