import { AsyncCallback } from './@ohos.base';
declare namespace media {
    interface AVPlayer { readonly state: string; release(): Promise<void>; }
    interface AVRecorder { readonly state: string; release(): Promise<void>; }
    interface VideoPlayer { readonly state: string; release(): Promise<void>; }
    interface AudioPlayer { readonly state: string; release(): void; }
    function createAVPlayer(): Promise<AVPlayer>;
    function createAVPlayer(callback: AsyncCallback<AVPlayer>): void;
    function createAVRecorder(): Promise<AVRecorder>;
    function createAVRecorder(callback: AsyncCallback<AVRecorder>): void;
    function createVideoPlayer(): Promise<VideoPlayer>;
    function createVideoPlayer(callback: AsyncCallback<VideoPlayer>): void;
    function createAudioPlayer(): AudioPlayer;
    function createWithCallbacks(onReady: (player: AVPlayer, err: Error) => void, onDone: () => void): void;
}
export default media;
