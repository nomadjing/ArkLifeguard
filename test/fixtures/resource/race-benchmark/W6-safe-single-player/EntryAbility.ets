import UIAbility from '@ohos.app.ability.UIAbility';
import window from '@ohos.window';
import media from '@ohos.multimedia.media';

export default class EntryAbility extends UIAbility {
    private player: media.AVPlayer | undefined = undefined;
    private windowDestroyed: boolean = false;

    onWindowStageCreate(_windowStage: window.WindowStage): void {
        this.initPlayer();
    }

    private async initPlayer(): Promise<void> {
        const player = await media.createAVPlayer();
        if (this.windowDestroyed) {
            await player.release();
            return;
        }
        this.player = player;
    }

    async onWindowStageDestroy(): Promise<void> {
        this.windowDestroyed = true;
        const player = this.player;
        if (player) {
            this.player = undefined;
            await player.release();
        }
    }
}
