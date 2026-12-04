import image from '@ohos.multimedia.image';

@Reusable
@Component
struct ReusableImageCard {
    @State pixelMap: image.PixelMap | undefined = undefined;

    aboutToAppear(): void {
        this.loadRemoteCover();
    }

    private async loadRemoteCover(): Promise<void> {
        const map = await image.createPixelMap(new ArrayBuffer(16), {});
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
        this.releaseCover();
    }

    aboutToReuse(params: Record<string, Object>): void {
        this.releaseCover();
        this.pixelMap = image.createPixelMapSync();
    }

    aboutToDisappear(): void {
        this.releaseCover();
    }

    build() {
        Column() {
            Text('Reusable Cover')
        }
    }
}

@Entry
@Component
struct ReusableUnguardedPage {
    build() {
        Column() {
            ReusableImageCard()
                .reuseId('cover-card')
        }
    }
}
