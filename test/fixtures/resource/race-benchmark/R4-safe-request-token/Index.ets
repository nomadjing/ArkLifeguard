import image from '@ohos.multimedia.image';

@Reusable
@Component
struct ReusableTokenCard {
    @State pixelMap: image.PixelMap | undefined = undefined;
    private activeToken: Object = new Object();

    aboutToAppear(): void {
        const token = new Object();
        this.activeToken = token;
        this.loadRemoteCover(token);
    }

    private async loadRemoteCover(token: Object): Promise<void> {
        const map = await image.createPixelMap(new ArrayBuffer(16), {});
        if (token !== this.activeToken) {
            map.release();
            return;
        }
        this.releaseCover();
        this.pixelMap = map;
    }

    private releaseCover(): void {
        if (!this.pixelMap) {
            return;
        }
        this.pixelMap.release();
        this.pixelMap = undefined;
    }

    aboutToRecycle(): void {
        this.activeToken = new Object();
        this.releaseCover();
    }

    aboutToReuse(params: Record<string, Object>): void {
        this.activeToken = new Object();
        this.releaseCover();
        this.pixelMap = image.createPixelMapSync();
    }

    aboutToDisappear(): void {
        this.activeToken = new Object();
        this.releaseCover();
    }

    build() {
        Column() {
            Text('Reusable Token Card')
        }
    }
}

@Entry
@Component
struct ReusableRequestTokenPage {
    build() {
        Column() {
            ReusableTokenCard()
                .reuseId('cover-card')
        }
    }
}
