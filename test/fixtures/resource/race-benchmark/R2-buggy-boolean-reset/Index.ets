import image from '@ohos.multimedia.image';

@Reusable
@Component
struct ReusableBooleanCard {
    @State pixelMap: image.PixelMap | undefined = undefined;
    private disposed: boolean = false;

    aboutToAppear(): void {
        this.disposed = false;
        this.loadRemoteCover();
    }

    private async loadRemoteCover(): Promise<void> {
        const map = await image.createPixelMap(new ArrayBuffer(16), {});
        if (this.disposed) {
            map.release();
            return;
        }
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
        this.disposed = true;
        this.releaseCover();
    }

    aboutToReuse(params: Record<string, Object>): void {
        this.disposed = false;
        this.releaseCover();
        this.pixelMap = image.createPixelMapSync();
    }

    aboutToDisappear(): void {
        this.disposed = true;
        this.releaseCover();
    }

    build() {
        Column() {
            Text('Reusable Boolean Card')
        }
    }
}

@Entry
@Component
struct ReusableBooleanResetPage {
    build() {
        Column() {
            ReusableBooleanCard()
                .reuseId('cover-card')
        }
    }
}
