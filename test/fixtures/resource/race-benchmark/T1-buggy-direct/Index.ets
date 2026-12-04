import audio from '@ohos.multimedia.audio';

@Entry
@Component
struct TouchRecordDirectPage {
    private capturer: audio.AudioCapturer | undefined = undefined;

    private async startRecord(): Promise<void> {
        const capturer = await audio.createAudioCapturer();
        this.capturer = capturer;
        await capturer.start();
    }

    private async stopRecord(): Promise<void> {
        if (!this.capturer) {
            return;
        }
        const current = this.capturer;
        this.capturer = undefined;
        await current.stop();
        await current.release();
    }

    handleTouch(event: TouchEvent): void {
        if (event.type === TouchType.Down) {
            this.startRecord();
        } else if (event.type === TouchType.Up) {
            this.stopRecord();
        }
    }

    build() {
        Row() {
            Text('Hold to Talk')
        }
        .onTouch(this.handleTouch)
    }
}
