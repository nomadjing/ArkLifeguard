import { AsyncCallback } from './@ohos.base';

declare namespace avSession {
    type AVSessionType = 'audio' | 'video' | 'voice_call' | 'video_call';
    interface AVSession {
        readonly sessionId: string;
        activate(): Promise<void>;
        destroy(): Promise<void>;
        destroy(callback: AsyncCallback<void>): void;
    }
    function createAVSession(context: Object, tag: string, type: AVSessionType): Promise<AVSession>;
    function createAVSession(context: Object, tag: string, type: AVSessionType, callback: AsyncCallback<AVSession>): void;
}
export default avSession;
