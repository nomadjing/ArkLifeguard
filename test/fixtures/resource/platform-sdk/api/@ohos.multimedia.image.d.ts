import { AsyncCallback } from './@ohos.base';

declare namespace image {
    interface ImageSource {
        release(): void;
        createPixelMap(): Promise<PixelMap>;
        createPixelMap(callback: AsyncCallback<PixelMap>): void;
        createPixelMap(options: Object, callback: AsyncCallback<PixelMap>): void;
        createPixelMapSync(): PixelMap;
    }
    interface PixelMap { release(): void; }
    interface ImagePacker { release(): void; }
    function createImageSource(path: string): ImageSource;
    function createPixelMap(colors: ArrayBuffer, options: Object): Promise<PixelMap>;
    function createPixelMap(colors: ArrayBuffer, options: Object, callback: AsyncCallback<PixelMap>): void;
    function createPixelMapSync(): PixelMap;
    function createImagePacker(): ImagePacker;
}
export default image;
