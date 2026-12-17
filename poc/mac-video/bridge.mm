#import <Foundation/Foundation.h>
#import <Metal/Metal.h>
#import <CoreVideo/CoreVideo.h>
#import <IOSurface/IOSurface.h>
extern "C" {
#include <libavformat/avformat.h>
#include <libavcodec/avcodec.h>
#include <libavutil/hwcontext.h>
}
#include <memory>
#include <atomic>
static std::atomic<int> leases;
struct Plane {
    CVPixelBufferRef picture;
    CVMetalTextureRef wrapper;
    Plane(CVPixelBufferRef p,CVMetalTextureRef w):picture(CVPixelBufferRetain(p)),wrapper(w){leases++;}
    ~Plane(){CFRelease(wrapper);CVPixelBufferRelease(picture);leases--;}
};
struct Context {
    AVFormatContext *format=nullptr;
    AVCodecContext *codec=nullptr;
    AVPacket *packet=av_packet_alloc();
    AVFrame *frame=av_frame_alloc();
    int track=-1;
    bool draining=false;
    __strong id<MTLDevice> device=nil;
    CVMetalTextureCacheRef cache=nullptr;
    ~Context(){
        av_frame_free(&frame); av_packet_free(&packet);
        avcodec_free_context(&codec); avformat_close_input(&format);
        if(cache)CFRelease(cache);
    }
    CVPixelBufferRef pixel(){return (CVPixelBufferRef)frame->data[3];}
};
static AVPixelFormat requireVT(AVCodecContext*,const AVPixelFormat *formats){
    for(;*formats!=AV_PIX_FMT_NONE;++formats)
        if(*formats==AV_PIX_FMT_VIDEOTOOLBOX)return *formats;
    return AV_PIX_FMT_NONE;
}
extern "C" Context *open_video(const char *path,void *gpu){
    @autoreleasepool {
        std::unique_ptr<Context> c(new Context);
        if(avformat_open_input(&c->format,path,nullptr,nullptr)<0||
           avformat_find_stream_info(c->format,nullptr)<0)return nullptr;
        const AVCodec *decoder=nullptr;
        c->track=av_find_best_stream(c->format,AVMEDIA_TYPE_VIDEO,-1,-1,&decoder,0);
        if(c->track<0)return nullptr;
        auto *p=c->format->streams[c->track]->codecpar;
        if(p->format!=AV_PIX_FMT_YUV420P||p->color_space!=AVCOL_SPC_BT709||
           p->color_range!=AVCOL_RANGE_MPEG||p->color_trc!=AVCOL_TRC_BT709||
           p->color_primaries!=AVCOL_PRI_BT709||p->width%2||p->height%2)return nullptr;
        c->device=(__bridge id<MTLDevice>)gpu;
        if(CVMetalTextureCacheCreate(NULL,NULL,c->device,NULL,&c->cache))return nullptr;
        c->codec=avcodec_alloc_context3(decoder);
        if(!c->codec||avcodec_parameters_to_context(c->codec,p)<0)return nullptr;
        c->codec->get_format=requireVT;
        if(av_hwdevice_ctx_create(&c->codec->hw_device_ctx,AV_HWDEVICE_TYPE_VIDEOTOOLBOX,
                                  nullptr,nullptr,0)<0||avcodec_open2(c->codec,decoder,nullptr)<0)return nullptr;
        return c.release();
    }
}
extern "C" int next_picture(Context *c,uint32_t *size,int64_t *pts){
    av_frame_unref(c->frame);
    for(;;){
        int rc=avcodec_receive_frame(c->codec,c->frame);
        if(rc==0)break;
        if(rc==AVERROR_EOF)return 0;
        if(rc!=AVERROR(EAGAIN)||c->draining)return -1;
        do {
            av_packet_unref(c->packet);
            rc=av_read_frame(c->format,c->packet);
        }while(rc>=0&&c->packet->stream_index!=c->track);
        if(rc<0&&rc!=AVERROR_EOF)return -2;
        c->draining=rc==AVERROR_EOF;
        if(avcodec_send_packet(c->codec,c->draining?nullptr:c->packet)<0)return -3;
    }
    if(c->frame->format!=AV_PIX_FMT_VIDEOTOOLBOX||!c->pixel())return -4;
    auto p=c->pixel();
    if(CVPixelBufferGetPixelFormatType(p)!='420v'||!CVPixelBufferGetIOSurface(p)||
       CVPixelBufferGetPlaneCount(p)!=2)return -5;
    for(int i=0;i<2;++i){
        if(CVPixelBufferGetWidthOfPlane(p,i)!=size_t(c->frame->width/(i+1))||
           CVPixelBufferGetHeightOfPlane(p,i)!=size_t(c->frame->height/(i+1)))return -6;
    }
    *pts=c->frame->best_effort_timestamp;
    if(*pts==AV_NOPTS_VALUE)return -7;
    size[0]=c->frame->width; size[1]=c->frame->height;
    return 1;
}
extern "C" void *plane_texture(Context *c,size_t i,Plane **lease){
    @autoreleasepool {
        auto p=c->pixel();
        const auto w=CVPixelBufferGetWidthOfPlane(p,i),h=CVPixelBufferGetHeightOfPlane(p,i);
        CVMetalTextureRef wrapper=nullptr;
        const auto fmt=i?MTLPixelFormatRG8Unorm:MTLPixelFormatR8Unorm;
        NSDictionary *attrs=@{(__bridge id)kCVMetalTextureUsage:@(MTLTextureUsageShaderRead)};
        auto result=CVMetalTextureCacheCreateTextureFromImage(NULL,c->cache,p,(__bridge CFDictionaryRef)attrs,fmt,w,h,i,&wrapper);
        if(result||!wrapper){fprintf(stderr,"plane %zu CVReturn %d\n",i,result);return nullptr;}
        id<MTLTexture> tex=CVMetalTextureGetTexture(wrapper);
        if(!tex||tex.device!=c->device||tex.pixelFormat!=fmt||tex.width!=w||tex.height!=h||
           tex.textureType!=MTLTextureType2D||tex.mipmapLevelCount!=1||tex.sampleCount!=1||
           tex.iosurface!=CVPixelBufferGetIOSurface(p)||tex.iosurfacePlane!=i){
            fprintf(stderr,"plane %zu backing mismatch\n",i); CFRelease(wrapper);return nullptr;
        }
        *lease=new Plane(p,wrapper);
        return (__bridge_retained void*)tex;
    }
}
extern "C" void release_plane(Plane *p){delete p;}
extern "C" int outstanding(){return leases.load();}
extern "C" int read_planes(Context *c,uint8_t *dest,size_t capacity){
    auto p=c->pixel();
    if(CVPixelBufferLockBaseAddress(p,kCVPixelBufferLock_ReadOnly))return -1;
    int rc=0;
    for(size_t i=0;i<2;i++){
        size_t pitch=CVPixelBufferGetBytesPerRowOfPlane(p,i),width=c->frame->width;
        auto base=(const uint8_t*)CVPixelBufferGetBaseAddressOfPlane(p,i);
        if(!base||pitch<width){rc=-2;break;}
        for(size_t y=0;y<CVPixelBufferGetHeightOfPlane(p,i);y++){
            if(capacity<width){rc=-3;break;}
            memcpy(dest,base+y*pitch,width); dest+=width;capacity-=width;
        }
    }
    CVPixelBufferUnlockBaseAddress(p,kCVPixelBufferLock_ReadOnly);
    return rc;
}
extern "C" void close_video(Context *p){delete p;}

extern "C" void *target_texture(void *gpu,uint32_t w,uint32_t h,void **handle){
    @autoreleasepool {
        id<MTLDevice> device=(__bridge id<MTLDevice>)gpu;
        NSDictionary *opts=@{(__bridge id)kIOSurfaceWidth:@(w),(__bridge id)kIOSurfaceHeight:@(h),
          (__bridge id)kIOSurfaceBytesPerElement:@4,(__bridge id)kIOSurfacePixelFormat:@((uint32_t)'RGBA'),
          (__bridge id)kIOSurfaceBytesPerRow:@(IOSurfaceAlignProperty(kIOSurfaceBytesPerRow,w*4))};
        IOSurfaceRef surface=IOSurfaceCreate((__bridge CFDictionaryRef)opts);
        if(!surface)return nullptr;
        MTLTextureDescriptor *d=[MTLTextureDescriptor texture2DDescriptorWithPixelFormat:MTLPixelFormatRGBA8Unorm width:w height:h mipmapped:NO];
        d.storageMode=MTLStorageModeShared;
        d.usage=MTLTextureUsageRenderTarget;
        id<MTLTexture> texture=[device newTextureWithDescriptor:d iosurface:surface plane:0];
        if(!texture||texture.iosurface!=surface){CFRelease(surface);return nullptr;}
        *handle=(void*)surface;
        return (__bridge_retained void*)texture;
    }
}
extern "C" void release_target(void *handle){CFRelease((IOSurfaceRef)handle);}
