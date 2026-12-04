import { audio } from '@kit.AudioKit';

export class AudioCaptureManager {
    static audioCapturer: audio.AudioCapturer | null = null;

    static async createAudioCapturer(): Promise<audio.AudioCapturer> {
        if (AudioCaptureManager.audioCapturer) {
            return AudioCaptureManager.audioCapturer;
        }
        AudioCaptureManager.audioCapturer = await audio.createAudioCapturer({});
        return AudioCaptureManager.audioCapturer;
    }

    static async startRecord(): Promise<void> {
        await AudioCaptureManager.createAudioCapturer();
        await AudioCaptureManager.audioCapturer?.start();
    }

    static async stopRecord(): Promise<void> {
        await AudioCaptureManager.audioCapturer?.stop();
        await AudioCaptureManager.audioCapturer?.release();
        AudioCaptureManager.audioCapturer = null;
    }
}
