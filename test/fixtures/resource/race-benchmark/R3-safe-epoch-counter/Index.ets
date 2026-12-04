import image from '@ohos.multimedia.image';

@Reusable
@Component
struct ReusableEpochCard {
    @State pixelMap: image.PixelMap | undefined = undefined;
    private generation: number = 0;

    aboutToAppear(): void {
        const gen = ++this.generation;
        this.loadRemoteCover(gen);
    }

    private async loadRemoteCover(gen: number): Promise<void> {
        const map = await image.createPixelMap(new ArrayBuffer(16), {});
        if (gen !== this.generation) {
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
        ++this.generation;
        this.releaseCover();
    }

    aboutToReuse(params: Record<string, Object>): void {
        ++this.generation;
        this.releaseCover();
        this.pixelMap = image.createPixelMapSync();
    }

    aboutToDisappear(): void {
        ++this.generation;
        this.releaseCover();
    }

    build() {
        Column() {
            Text('Reusable Epoch Card')
        }
    }
}

@Entry
@Component
struct ReusableEpochCounterPage {
    build() {
        Column() {
            ReusableEpochCard()
                .reuseId('cover-card')
        }
    }
}
