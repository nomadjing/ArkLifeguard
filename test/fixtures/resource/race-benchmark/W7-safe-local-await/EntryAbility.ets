import UIAbility from '@ohos.app.ability.UIAbility';
import window from '@ohos.window';
import media from '@ohos.multimedia.media';

export default class EntryAbility extends UIAbility {
    onWindowStageCreate(_windowStage: window.WindowStage): void {
        this.runWithPlayer();
    }

    private async runWithPlayer(): Promise<void> {
        const player = await media.createAVPlayer();
        await player.release();
    }

    onWindowStageDestroy(): void {
    }
}
