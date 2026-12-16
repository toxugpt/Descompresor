#import <React/RCTBridgeModule.h>
#import <UIKit/UIKit.h>

@interface PreviewArchiveSource : NSObject <UIDocumentPickerDelegate, UIAdaptivePresentationControllerDelegate>
@property (atomic, readonly) NSURL *fileURL;
- (void)pick:(RCTPromiseResolveBlock)resolve reject:(RCTPromiseRejectBlock)reject;
- (void)readOffset:(double)offset length:(double)length
           resolve:(RCTPromiseResolveBlock)resolve reject:(RCTPromiseRejectBlock)reject;
- (void)close:(RCTPromiseResolveBlock)resolve;
@end
