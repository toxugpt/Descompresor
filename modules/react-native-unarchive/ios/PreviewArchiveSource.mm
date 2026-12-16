#import "PreviewArchiveSource.h"
#import <React/RCTUtils.h>
#import <UniformTypeIdentifiers/UniformTypeIdentifiers.h>

#include <cmath>
#include <sys/stat.h>
#include <unistd.h>

namespace {
constexpr NSUInteger ReadBlock = 256 * 1024;
constexpr uint64_t MaxSafeInteger = 9007199254740991ULL;
}

@interface PreviewArchiveSource ()
@property (atomic, readwrite) NSURL *fileURL;
@end

@implementation PreviewArchiveSource {
  dispatch_queue_t _fileQueue;
  NSFileHandle *_file;
  NSURL *_scopeURL;
  uint64_t _size;
  BOOL _scoped;
  RCTPromiseResolveBlock _pickResolve;
  RCTPromiseRejectBlock _pickReject;
}

- (instancetype)init {
  if ((self = [super init])) {
    _fileQueue = dispatch_queue_create("com.descompresor.preview", DISPATCH_QUEUE_SERIAL);
  }
  return self;
}

- (void)releaseFile {
  [_file closeAndReturnError:nullptr];
  _file = nil;
  if (_scoped) [_scopeURL stopAccessingSecurityScopedResource];
  _scopeURL = nil;
  _scoped = NO;
  _size = 0;
  self.fileURL = nil;
}

- (void)pick:(RCTPromiseResolveBlock)resolve reject:(RCTPromiseRejectBlock)reject {
  dispatch_async(dispatch_get_main_queue(), ^{
    UIViewController *presenter = RCTPresentedViewController();
    if (!presenter || self->_pickResolve || self.fileURL) {
      reject(@"PREVIEW_PICKER", @"No se pudo abrir el selector de archivos.", nil);
      return;
    }
    self->_pickResolve = resolve;
    self->_pickReject = reject;
    UIDocumentPickerViewController *picker = [[UIDocumentPickerViewController alloc]
      initForOpeningContentTypes:@[UTTypeItem] asCopy:NO];
    picker.delegate = self;
    picker.allowsMultipleSelection = NO;
    picker.modalPresentationStyle = UIModalPresentationPageSheet;
    picker.presentationController.delegate = self;
    [presenter presentViewController:picker animated:YES completion:nil];
  });
}

- (void)documentPickerWasCancelled:(UIDocumentPickerViewController *)controller {
  RCTPromiseResolveBlock resolve = _pickResolve;
  _pickResolve = nil;
  _pickReject = nil;
  if (resolve) resolve(@"null");
}

- (void)presentationControllerDidDismiss:(UIPresentationController *)presentationController {
  [self documentPickerWasCancelled:(UIDocumentPickerViewController *)presentationController.presentedViewController];
}

- (void)documentPicker:(UIDocumentPickerViewController *)controller didPickDocumentsAtURLs:(NSArray<NSURL *> *)urls {
  RCTPromiseResolveBlock resolve = _pickResolve;
  RCTPromiseRejectBlock reject = _pickReject;
  _pickResolve = nil;
  _pickReject = nil;
  NSURL *url = urls.firstObject;
  if (!resolve || !reject) return;
  if (!url.isFileURL) {
    reject(@"PREVIEW_SOURCE", @"Selecciona un archivo que se pueda leer en el dispositivo.", nil);
    return;
  }

  dispatch_async(_fileQueue, ^{
    self->_scopeURL = url;
    self->_scoped = [url startAccessingSecurityScopedResource];
    NSFileCoordinator *coordinator = [[NSFileCoordinator alloc] initWithFilePresenter:nil];
    NSError *coordinationError = nil;
    [coordinator coordinateReadingItemAtURL:url options:0 error:&coordinationError byAccessor:^(NSURL *readURL) {
      self->_file = [NSFileHandle fileHandleForReadingFromURL:readURL error:nullptr];
      if (self->_file) self.fileURL = readURL;
    }];
    struct stat status = {};
    if (coordinationError || !self->_file || fstat(self->_file.fileDescriptor, &status) != 0 ||
        !S_ISREG(status.st_mode) || status.st_size <= 0 || static_cast<uint64_t>(status.st_size) > MaxSafeInteger) {
      [self releaseFile];
      reject(@"PREVIEW_SOURCE", @"No se pudo abrir el comprimido para leerlo directamente.", nil);
      return;
    }
    self->_size = static_cast<uint64_t>(status.st_size);
    NSDictionary *entry = @{@"name": url.lastPathComponent, @"size": @(self->_size)};
    NSData *encoded = [NSJSONSerialization dataWithJSONObject:entry options:0 error:nullptr];
    if (!encoded) {
      [self releaseFile];
      reject(@"PREVIEW_SOURCE", @"No se pudieron leer los datos del fichero.", nil);
      return;
    }
    resolve([[NSString alloc] initWithData:encoded encoding:NSUTF8StringEncoding]);
  });
}

- (void)readOffset:(double)offset length:(double)length
           resolve:(RCTPromiseResolveBlock)resolve reject:(RCTPromiseRejectBlock)reject {
  dispatch_async(_fileQueue, ^{
    if (!self->_file || !std::isfinite(offset) || offset < 0 || std::trunc(offset) != offset || offset > self->_size ||
        !std::isfinite(length) || length < 0 || std::trunc(length) != length || length > ReadBlock ||
        length > self->_size - offset) {
      reject(@"PREVIEW_READ", @"El comprimido referencia una posición inválida.", nil);
      return;
    }
    NSError *error = nil;
    if (![self->_file seekToOffset:static_cast<unsigned long long>(offset) error:&error]) {
      reject(@"PREVIEW_READ", @"No se pudo buscar en el comprimido.", error);
      return;
    }
    NSData *data = [self->_file readDataUpToLength:static_cast<NSUInteger>(length) error:&error];
    if (error || data.length != static_cast<NSUInteger>(length)) {
      reject(@"PREVIEW_READ", @"La lectura del comprimido quedó incompleta.", error);
      return;
    }
    resolve([data base64EncodedStringWithOptions:0]);
  });
}

- (void)close:(RCTPromiseResolveBlock)resolve {
  dispatch_async(_fileQueue, ^{
    [self releaseFile];
    resolve(nil);
  });
}

- (void)dealloc {
  [self releaseFile];
}
@end
