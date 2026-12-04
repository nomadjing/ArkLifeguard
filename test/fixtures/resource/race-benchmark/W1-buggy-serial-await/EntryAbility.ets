import UIAbility from '@ohos.app.ability.UIAbility';
import window from '@ohos.window';
import media from '@ohos.multimedia.media';
import avSession from '@ohos.multimedia.avsession';

export default class EntryAbility extends UIAbility {
    private player: media.AVPlayer | undefined = undefined;
    private session: avSession.AVSession | undefined = undefined;

    onWindowStageCreate(windowStage: window.WindowStage): void {
        this.initMedia();
    }

    private async initMedia(): Promise<void> {
        this.player = await media.createAVPlayer();
        this.session = await avSession.createAVSession(this.context, 'MusicSession', 'audio');
        await this.session.activate();
    }

    onWindowStageDestroy(): void {
        if (this.player && this.session) {
            this.player.release();
            this.session.destroy();
            this.player = undefined;
            this.session = undefined;
        }
    }

    onDestroy(): void {
    }
}
