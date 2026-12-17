#import <Foundation/Foundation.h>
#import <VideoToolbox/VideoToolbox.h>
#import <IOSurface/IOSurface.h>
extern "C" {
#include <libavformat/avformat.h>
#include <libavutil/pixdesc.h>
}
#include <algorithm>
#include <chrono>
#include <mutex>
#include <stdexcept>
#include <vector>

using Clock = std::chrono::steady_clock;
static double now() { return std::chrono::duration<double, std::milli>(Clock::now().time_since_epoch()).count(); }
static NSString *four(uint32_t n) {
    return [NSString stringWithFormat:@"%c%c%c%c",n>>24,n>>16&255,n>>8&255,n&255];
}
static void check(int code, const char *stage) {
    if (code) throw std::runtime_error(std::string(stage)+" "+std::to_string(code));
}
template<class T> struct Owned {
    T p=nullptr;
    Owned()=default;
    Owned(const Owned&)=delete;
    ~Owned(){if(p) CFRelease(p);}
};
struct Demux {
    AVFormatContext *file=nullptr;
    AVPacket *pkt=av_packet_alloc();
    ~Demux(){av_packet_free(&pkt);avformat_close_input(&file);}
};
struct Input { CMTime pts; double start; };
struct State {
    std::mutex lock;
    std::vector<int64_t> pts;
    std::vector<double> latencies;
    int errors=0,dropped=0,mismatch=0,badCodes=0,async=0,surfaces=0,backsteps=0;
    bool barcode=false;
    unsigned fmt=0;
    size_t width=0,height=0,stride=0,planes=0;
    double first=0;
    int status=0;
    NSString *__strong matrix=nil;
};
static void receive(void *ref,void *tag,OSStatus status,VTDecodeInfoFlags flags,
                    CVImageBufferRef image,CMTime pts,CMTime) {
    @autoreleasepool {
        auto &s=*static_cast<State*>(ref);
        auto &in=*static_cast<Input*>(tag);
        std::lock_guard guard(s.lock);
        if(flags&kVTDecodeInfo_FrameDropped) s.dropped++;
        if(status || !image || !CMTIME_IS_NUMERIC(pts)){
            s.errors++;
            s.status=status;
            return;
        }
        if(flags&kVTDecodeInfo_Asynchronous)s.async++;
        if(!s.first)s.first=now();
        s.latencies.push_back(now()-in.start);
        if(CMTimeCompare(in.pts,pts))s.mismatch++;
        int64_t us=CMTimeConvertScale(pts,1000000,kCMTimeRoundingMethod_Default).value;
        if(!s.pts.empty()&&us<s.pts.back())s.backsteps++;
        s.pts.push_back(us);
        s.surfaces+=CVPixelBufferGetIOSurface(image)!=nullptr;
        s.fmt=CVPixelBufferGetPixelFormatType(image);
        s.width=CVPixelBufferGetWidth(image);
        s.height=CVPixelBufferGetHeight(image);
        s.planes=CVPixelBufferGetPlaneCount(image);
        s.stride=CVPixelBufferGetBytesPerRowOfPlane(image,0);
        if(!s.matrix) s.matrix=CFBridgingRelease(CVBufferCopyAttachment(image,kCVImageBufferYCbCrMatrixKey,nullptr));
        if(s.barcode){
            if(s.fmt!='420v'||CVPixelBufferLockBaseAddress(image,kCVPixelBufferLock_ReadOnly)){
                s.errors++; return;
            }
            auto y=(const uint8_t*)CVPixelBufferGetBaseAddressOfPlane(image,0)+s.stride*(s.height/2);
            int value=0;
            for(int bit=0;bit<12;bit++) if(y[(2*bit+1)*s.width/24]>128)value|=1<<bit;
            if(value!=CMTimeConvertScale(pts,30,kCMTimeRoundingMethod_Default).value)s.badCodes++;
            CVPixelBufferUnlockBaseAddress(image,kCVPixelBufferLock_ReadOnly);
        }
    }
}
struct Decoder {
    VTDecompressionSessionRef session=nullptr;
    ~Decoder(){
        if(session){
            VTDecompressionSessionWaitForAsynchronousFrames(session);
            VTDecompressionSessionInvalidate(session);
            CFRelease(session);
        }
    }
};
static CMTime timestamp(int64_t tick,AVRational tb){
    if(tick==AV_NOPTS_VALUE)return kCMTimeInvalid;
    int64_t value;
    if(tb.den<=0||tb.num<=0||__builtin_mul_overflow(tick,(int64_t)tb.num,&value))
        throw std::runtime_error("invalid time base");
    return CMTimeMake(value,tb.den);
}
// This fixture has length-prefixed HEVC in hvc1. A CRA is flagged as
// a keyframe even when the following RASL pictures require earlier references.
static int firstVCL(const AVPacket *packet,const AVCodecParameters *codec){
    if(codec->extradata_size<22)throw std::runtime_error("short hvcC");
    const size_t len=(codec->extradata[21]&3)+1;
    const uint8_t *p=packet->data;
    size_t left=packet->size;
    while(left>=len){
        size_t n=0;
        for(size_t i=0;i<len;i++)n=n*256+*p++;
        left-=len;
        if(n>left||n<2)throw std::runtime_error("invalid NAL");
        int type=(p[0]>>1)&63;
        if(type<=31)return type;
        p+=n;left-=n;
    }
    return -1;
}
static void run(NSMutableDictionary *row, const char *path, NSString *mode,int limit,int seek,bool barcode) {
    if(limit<1||limit>10000)throw std::runtime_error("expected 1..10000 access units");
    auto start=now();
    Demux dm;
    check(avformat_open_input(&dm.file,path,nullptr,nullptr),"open");
    check(avformat_find_stream_info(dm.file,nullptr),"stream");
    int stream=av_find_best_stream(dm.file,AVMEDIA_TYPE_VIDEO,-1,-1,nullptr,0);
    if(stream<0)throw std::runtime_error("no video");
    AVStream *st=dm.file->streams[stream];
    auto *c=st->codecpar;
    const auto tb=st->time_base;
    const auto codec=__builtin_bswap32(c->codec_tag);
    row[@"codec"]=four(codec);
    row[@"codecHint"]=@(VTIsHardwareDecodeSupported(codec));
    row[@"inputFmt"]=@(av_get_pix_fmt_name((AVPixelFormat)c->format)?:"unknown");
    bool ten=c->format==AV_PIX_FMT_YUV420P10LE;
    if(codec!='avc1' && codec!='hvc1' && codec!='apch')throw std::runtime_error("unsupported sample entry");
    if(seek>=0) check(av_seek_frame(dm.file,stream,av_rescale_q(seek,{1,30},tb),AVSEEK_FLAG_BACKWARD),"seek");
    NSMutableDictionary *extensions=[NSMutableDictionary new];
    if(codec!='apch'){
        if(!c->extradata||c->extradata_size<7||c->extradata[0]!=1)throw std::runtime_error("missing avcC/hvcC");
        extensions[(__bridge id)kCMFormatDescriptionExtension_SampleDescriptionExtensionAtoms]=@{
          (codec=='avc1'?@"avcC":@"hvcC"):[NSData dataWithBytes:c->extradata length:c->extradata_size]};
    }
    if(c->color_space==AVCOL_SPC_BT709||c->color_space==AVCOL_SPC_BT2020_NCL)
        extensions[(__bridge id)kCMFormatDescriptionExtension_YCbCrMatrix]=(__bridge id)(c->color_space==AVCOL_SPC_BT709?kCVImageBufferYCbCrMatrix_ITU_R_709_2:kCVImageBufferYCbCrMatrix_ITU_R_2020);
    Owned<CMVideoFormatDescriptionRef> desc;
    check(CMVideoFormatDescriptionCreate(NULL,codec,c->width,c->height,(__bridge CFDictionaryRef)extensions,&desc.p),"format");
    NSDictionary *spec=@{(__bridge id)kVTVideoDecoderSpecification_RequireHardwareAcceleratedVideoDecoder:@YES};
    uint32_t format=codec=='apch'?'x422':ten?'x420':c->color_range==AVCOL_RANGE_JPEG?'420f':'420v';
    row[@"requested"]=four(format);
    NSDictionary *attrs=@{(__bridge id)kCVPixelBufferPixelFormatTypeKey:@(format),
        (__bridge id)kCVPixelBufferIOSurfacePropertiesKey:@{},
        (__bridge id)kCVPixelBufferMetalCompatibilityKey:@YES};
    State s;
    s.barcode=barcode;
    // A callback can precede the return from DecodeFrame or arrive during drain.
    std::vector<Input> inputs(limit);
    Decoder dec;
    VTDecompressionOutputCallbackRecord cb={receive,&s};
    auto create=now();
    check(VTDecompressionSessionCreate(NULL,desc.p,(__bridge CFDictionaryRef)spec,(__bridge CFDictionaryRef)attrs,&cb,&dec.session),"create");
    row[@"createMs"]=@(now()-create);
    Owned<CFTypeRef> used;
    check(VTSessionCopyProperty(dec.session,kVTDecompressionPropertyKey_UsingHardwareAcceleratedVideoDecoder,NULL,&used.p),"hardware-property");
    row[@"hardware"]=@((bool)(used.p&&CFEqual(used.p,kCFBooleanTrue)));
    if(![row[@"hardware"] boolValue])throw std::runtime_error("hardware unconfirmed");
    VTDecodeFrameFlags flags=0;
    if([mode isEqual:@"raw-seek"]||[mode isEqual:@"async"]||[mode isEqual:@"temporal"])flags=kVTDecodeFrame_EnableAsynchronousDecompression;
    else if(![mode isEqual:@"sync"])throw std::runtime_error("invalid mode");
    if([mode isEqual:@"temporal"])flags|=kVTDecodeFrame_EnableTemporalProcessing;
    int submitted=0,skipped=0;
    bool leading=false;
    auto begin=now();
    int rc;
    while(submitted<limit && (rc=av_read_frame(dm.file,dm.pkt))>=0){
        auto *p=dm.pkt;
        if(p->stream_index!=stream){av_packet_unref(p);continue;}
        if(p->pts==AV_NOPTS_VALUE || p->size<=0)throw std::runtime_error("missing PTS or payload");
        if(!submitted && !(p->flags&AV_PKT_FLAG_KEY))throw std::runtime_error("missing sync sample");
        if(av_packet_get_side_data(p,AV_PKT_DATA_NEW_EXTRADATA,nullptr))throw std::runtime_error("format change");
        if(codec=='hvc1'&&seek>=0){
            int nal=firstVCL(p,c);
            if(!submitted){
                leading=nal==21;
                row[@"accessNal"]=@(nal);
                row[@"accessPts30"]=@(av_rescale_q(p->pts,tb,{1,30}));
            }else if(leading){
                if(nal==8||nal==9){
                    if(![mode isEqual:@"raw-seek"]){
                        skipped++;
                        av_packet_unref(p);
                        continue;
                    }
                }else if(nal>=0&&nal!=6&&nal!=7)leading=false;
            }
        }
        Owned<CMBlockBufferRef> block;
        Owned<CMSampleBufferRef> sample;
        size_t len=p->size;
        check(CMBlockBufferCreateWithMemoryBlock(NULL,NULL,len,kCFAllocatorDefault,NULL,0,len,0,&block.p),"allocate");
        check(CMBlockBufferReplaceDataBytes(p->data,block.p,0,len),"copy compressed access unit");
        CMSampleTimingInfo timing={timestamp(p->duration,tb),timestamp(p->pts,tb),timestamp(p->dts,tb)};
        check(CMSampleBufferCreateReady(NULL,block.p,desc.p,1,1,&timing,1,&len,&sample.p),"sample");
        if(!(p->flags&AV_PKT_FLAG_KEY)){
            auto *list=CMSampleBufferGetSampleAttachmentsArray(sample.p,true);
            CFDictionarySetValue((CFMutableDictionaryRef)CFArrayGetValueAtIndex(list,0),kCMSampleAttachmentKey_NotSync,kCFBooleanTrue);
        }
        auto &slot=inputs[submitted];
        slot={timing.presentationTimeStamp,now()};
        VTDecodeInfoFlags info=0;
        check(VTDecompressionSessionDecodeFrame(dec.session,sample.p,flags,&slot,&info),"decode");
        if(info&kVTDecodeInfo_FrameDropped)throw std::runtime_error("synchronous drop");
        submitted++;
        av_packet_unref(p);
    }
    if(submitted<limit&&rc!=AVERROR_EOF)check(rc,"read");
    auto beforeWait=now();
    check(VTDecompressionSessionWaitForAsynchronousFrames(dec.session),"drain");
    double end=now();
    if(!submitted)throw std::runtime_error("empty input");
    row[@"raslOmitted"]=@(skipped);
    row[@"submitted"]=@(submitted);
    row[@"frames"]=@(s.pts.size());
    row[@"firstMs"]=@(s.first-start);
    row[@"decodeMs"]=@(end-begin);
    row[@"drainMs"]=@(end-beforeWait);
    row[@"fps"]=@(1000*s.pts.size()/(end-begin));
    row[@"status"]=@(s.status);
    row[@"errors"]=@(s.errors);
    row[@"drops"]=@(s.dropped);
    row[@"ioSurfaces"]=@(s.surfaces);
    row[@"asyncCallbacks"]=@(s.async);
    row[@"backsteps"]=@(s.backsteps);
    row[@"wrongPTS"]=@(s.mismatch);
    row[@"wrongCodes"]=@(s.badCodes);
    row[@"pixel"]=s.fmt?four(s.fmt):@"none";
    row[@"width"]=@(s.width);row[@"height"]=@(s.height);
    row[@"planes"]=@(s.planes);row[@"stride"]=@(s.stride);
    row[@"matrix"]=s.matrix?:@"absent";
    if(s.latencies.size()){
        std::sort(s.latencies.begin(),s.latencies.end());
        row[@"callbackP95Ms"]=@(s.latencies[ceil(s.latencies.size()*.95)-1]);
    }
    if(seek>=0){
        int64_t wanted=CMTimeConvertScale(CMTimeMake(seek,30),1000000,kCMTimeRoundingMethod_Default).value;
        row[@"targetFound"]=@(std::find(s.pts.begin(),s.pts.end(),wanted)!=s.pts.end());
        if(![row[@"targetFound"] boolValue])throw std::runtime_error("seek target missing");
    }
    std::vector<int64_t> expected;
    for(int i=0;i<submitted;i++)
        expected.push_back(CMTimeConvertScale(inputs[i].pts,1000000,kCMTimeRoundingMethod_Default).value);
    std::sort(expected.begin(),expected.end());
    std::sort(s.pts.begin(),s.pts.end());
    if(s.errors||s.mismatch||s.dropped||s.badCodes||s.pts!=expected||s.surfaces!=submitted||
        s.fmt!=format||s.width!=size_t(c->width)||s.height!=size_t(c->height))
        throw std::runtime_error("frame contract");
}
int main(int argc,char **argv){
    @autoreleasepool {
        if(argc!=6){fprintf(stderr,"vt file sync|async|temporal|raw-seek packets seek30fpsOrMinus1 barcode01\n");return 2;}
        NSMutableDictionary *row=[@{@"file":[@(argv[1]) lastPathComponent],@"mode":@(argv[2]),@"seek":@(atoi(argv[4])),@"barcode":@(atoi(argv[5]))} mutableCopy];
        try { run(row,argv[1],@(argv[2]),atoi(argv[3]),atoi(argv[4]),atoi(argv[5])); }
        catch(const std::exception &e){row[@"error"]=@(e.what());}
        NSData *json=[NSJSONSerialization dataWithJSONObject:row options:NSJSONWritingSortedKeys error:nil];
        if(!json)return 3;
        fwrite(json.bytes,1,json.length,stdout);puts("");
        return row[@"error"]?1:0;
    }
}
