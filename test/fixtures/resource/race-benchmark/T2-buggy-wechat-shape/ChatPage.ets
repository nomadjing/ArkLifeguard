import { AudioCaptureManager } from './AudioCaptureManager';

@Entry
@Component
struct ChatPage {
    onStartRecord = (): void => {
        AudioCaptureManager.startRecord();
    };

    stopRecord = async (): Promise<void> => {
        await AudioCaptureManager.stopRecord();
    };

    onPressTalk = async (event: TouchEvent): Promise<void> => {
        if (event.type === TouchType.Down) {
            this.onStartRecord();
        } else if (event.type === TouchType.Up) {
            await this.stopRecord();
        }
    };

    build() {
        Row() {
            Text('Hold to Talk')
        }
        .onTouch(this.onPressTalk)
    }
}
