import audio from '@ohos.multimedia.audio';

@Entry
@Component
struct TouchRecordSessionTokenPage {
    private capturer: audio.AudioCapturer | undefined = undefined;
    private nextSession: number = 0;
    private activeSession: number = 0;

    private async startRecord(sessionId: number): Promise<void> {
        const capturer = await audio.createAudioCapturer();
        if (this.activeSession !== sessionId) {
            await capturer.release();
            return;
        }
        this.capturer = capturer;
        await capturer.start();
    }

    private async stopRecord(): Promise<void> {
        this.activeSession = 0;
        const current = this.capturer;
        if (!current) {
            return;
        }
        this.capturer = undefined;
        await current.stop();
        await current.release();
    }

    handleTouch(event: TouchEvent): void {
        if (event.type === TouchType.Down) {
            const sessionId = ++this.nextSession;
            this.activeSession = sessionId;
            this.startRecord(sessionId);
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
