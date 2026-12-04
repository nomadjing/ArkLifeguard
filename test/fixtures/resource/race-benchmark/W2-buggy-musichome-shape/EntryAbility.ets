import UIAbility from '@ohos.app.ability.UIAbility';
import window from '@ohos.window';
import { MediaService } from './MediaService';

export default class EntryAbility extends UIAbility {
    onWindowStageCreate(windowStage: window.WindowStage): void {
        windowStage.loadContent('pages/Index', (err) => {
            if (err) {
                return;
            }
            MediaService.getInstance(this.context);
        });
    }

    async onWindowStageDestroy(): Promise<void> {
        await MediaService.getInstance(this.context).release();
    }

    onDestroy(): void {
    }
}
