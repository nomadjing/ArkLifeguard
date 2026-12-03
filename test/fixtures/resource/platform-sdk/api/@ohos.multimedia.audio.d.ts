import { AsyncCallback } from './@ohos.base';

declare namespace audio {
    interface AudioRenderer { release(): Promise<void>; }
    interface AudioCapturer { release(): Promise<void>; }
    function createAudioRenderer(): Promise<AudioRenderer>;
    function createAudioRenderer(options: Object, callback: AsyncCallback<AudioRenderer>): void;
    function createAudioCapturer(): Promise<AudioCapturer>;
    function createAudioCapturer(options: Object, callback: AsyncCallback<AudioCapturer>): void;
}
export default audio;
