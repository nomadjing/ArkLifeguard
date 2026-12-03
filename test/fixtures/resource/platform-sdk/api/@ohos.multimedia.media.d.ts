declare namespace media {
    interface AVPlayer { readonly state: string; release(): Promise<void>; }
    interface AVRecorder { readonly state: string; release(): Promise<void>; }
    interface VideoPlayer { readonly state: string; release(): Promise<void>; }
    interface AudioPlayer { readonly state: string; release(): void; }
    function createAVPlayer(): Promise<AVPlayer>;
    function createAVPlayer(callback: (err: Error, player: AVPlayer) => void): void;
    function createAVRecorder(): Promise<AVRecorder>;
    function createVideoPlayer(): Promise<VideoPlayer>;
    function createAudioPlayer(): AudioPlayer;
}
export default media;
