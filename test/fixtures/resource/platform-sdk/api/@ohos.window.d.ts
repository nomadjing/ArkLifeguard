import { AsyncCallback } from './@ohos.base';

declare namespace window {
    interface WindowStage {
        loadContent(path: string): Promise<void>;
        loadContent(path: string, callback: AsyncCallback<void>): void;
    }
}
export default window;
