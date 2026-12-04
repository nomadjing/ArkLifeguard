import UIAbility from '@ohos.app.ability.UIAbility';
import window from '@ohos.window';
import media from '@ohos.multimedia.media';
import avSession from '@ohos.multimedia.avsession';

export default class EntryAbility extends UIAbility {
    private player: media.AVPlayer | undefined = undefined;
    private session: avSession.AVSession | undefined = undefined;
    private windowDestroyed: boolean = false;

    onWindowStageCreate(windowStage: window.WindowStage): void {
        this.windowDestroyed = false;
        this.initMedia();
    }

    private async initMedia(): Promise<void> {
        const player = await media.createAVPlayer();
        if (this.windowDestroyed) {
            await player.release();
            return;
        }
        this.player = player;
        const session = await avSession.createAVSession(this.context, 'MusicSession', 'audio');
        if (this.windowDestroyed) {
            await session.destroy();
            return;
        }
        this.session = session;
        await session.activate();
    }

    async onWindowStageDestroy(): Promise<void> {
        this.windowDestroyed = true;
        if (this.player) {
            await this.player.release();
            this.player = undefined;
        }
        if (this.session) {
            await this.session.destroy();
            this.session = undefined;
        }
    }

    onDestroy(): void {
    }
}
