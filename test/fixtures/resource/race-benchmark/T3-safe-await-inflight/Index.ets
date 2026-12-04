import audio from '@ohos.multimedia.audio';

@Entry
@Component
struct TouchRecordAwaitInflightPage {
    private capturer: audio.AudioCapturer | undefined = undefined;
    private creating: Promise<audio.AudioCapturer> | undefined = undefined;
    private stopped: boolean = false;

    private async startRecord(): Promise<void> {
        if (this.creating || this.capturer) {
            return;
        }
        this.stopped = false;
        const pending = audio.createAudioCapturer();
        this.creating = pending;
        const capturer = await pending;
        this.creating = undefined;
        if (this.stopped) {
            return;
        }
        this.capturer = capturer;
        await capturer.start();
    }

    private async stopRecord(): Promise<void> {
        this.stopped = true;
        const pending = this.creating;
        this.creating = undefined;
        const current = this.capturer ?? (pending ? await pending : undefined);
        this.capturer = undefined;
        if (!current) {
            return;
        }
        await current.stop();
        await current.release();
    }

    handleTouch(event: TouchEvent): void {
        if (event.type === TouchType.Down) {
            this.startRecord();
        } else if (event.type === TouchType.Up || event.type === TouchType.Cancel) {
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
