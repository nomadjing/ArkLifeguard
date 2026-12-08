import http from '@ohos.net.http';
import fs from '@ohos.file.fs';
import fileio from '@ohos.fileio';
import image from '@ohos.multimedia.image';
import media from '@ohos.multimedia.media';
import audio from '@ohos.multimedia.audio';
import camera from '@ohos.multimedia.camera';
import relationalStore from '@ohos.data.relationalStore';
import rdb from '@ohos.data.rdb';
import backgroundTaskManager from '@ohos.resourceschedule.backgroundTaskManager';
import avSession from '@ohos.multimedia.avsession';
export class PlatformCases {
    private firstPlayer?: media.AVPlayer;
    private secondPlayer?: media.AVPlayer;

    static async playerFactory(): Promise<media.AVPlayer> {
        return await media.createAVPlayer();
    }

    async acquirePlayerPair(): Promise<void> {
        this.firstPlayer = await PlatformCases.playerFactory();
        this.secondPlayer = await PlatformCases.playerFactory();
    }

    static async playerFactoryPairLeak(): Promise<void> {
        const owner = new PlatformCases();
        await owner.acquirePlayerPair();
        owner.firstPlayer?.release();
    }

    static async playerFactoryPairRelease(): Promise<void> {
        const owner = new PlatformCases();
        await owner.acquirePlayerPair();
        owner.firstPlayer?.release();
        owner.secondPlayer?.release();
    }

    static httpLeak(): void { const h = http.createHttp();  }
    static httpRelease(): void { const h = http.createHttp(); h.destroy(); }
    static fileLeak(): void { const h = fs.openSync("x");  }
    static fileRelease(): void { const h = fs.openSync("x"); fs.closeSync(h.fd); }
    static fileioLeak(): void { const h = fileio.openSync("x");  }
    static fileioRelease(): void { const h = fileio.openSync("x"); fileio.closeSync(h); }
    static sourceLeak(): void { const h = image.createImageSource("x");  }
    static sourceRelease(): void { const h = image.createImageSource("x"); h.release(); }
    static pixelLeak(): void { const h = image.createPixelMapSync();  }
    static pixelRelease(): void { const h = image.createPixelMapSync(); h.release(); }
    static packerLeak(): void { const h = image.createImagePacker();  }
    static packerRelease(): void { const h = image.createImagePacker(); h.release(); }
    static async playerLeak(): Promise<void> { const h = await media.createAVPlayer();  }
    static async playerRelease(): Promise<void> { const h = await media.createAVPlayer(); h.release(); }
    static async recorderLeak(): Promise<void> { const h = await media.createAVRecorder(); }
    static async recorderRelease(): Promise<void> { const h = await media.createAVRecorder(); await h.release(); }
    static async videoPlayerLeak(): Promise<void> { const h = await media.createVideoPlayer(); }
    static async videoPlayerRelease(): Promise<void> { const h = await media.createVideoPlayer(); await h.release(); }
    static audioPlayerLeak(): void { const h = media.createAudioPlayer(); }
    static audioPlayerRelease(): void { const h = media.createAudioPlayer(); h.release(); }
    static async rendererLeak(): Promise<void> { const h = await audio.createAudioRenderer();  }
    static async rendererRelease(): Promise<void> { const h = await audio.createAudioRenderer(); h.release(); }
    static async capturerLeak(): Promise<void> { const h = await audio.createAudioCapturer();  }
    static async capturerRelease(): Promise<void> { const h = await audio.createAudioCapturer(); h.release(); }
    static captureSessionLeak(mgr: camera.CameraManager): void { const s = mgr.createCaptureSession(); }
    static async captureSessionRelease(mgr: camera.CameraManager): Promise<void> { const s = mgr.createCaptureSession(); await s.release(); }
    static cameraSessionLeak(mgr: camera.CameraManager): void { const s = mgr.createSession(0); }
    static async cameraSessionRelease(mgr: camera.CameraManager): Promise<void> { const s = mgr.createSession(0); await s.release(); }
    static cameraInputLeak(mgr: camera.CameraManager): void { const i = mgr.createCameraInput(0, 0); }
    static async cameraInputRelease(mgr: camera.CameraManager): Promise<void> { const i = mgr.createCameraInput(0, 0); await i.close(); }
    static async rdbResultLeak(store: rdb.RdbStore): Promise<void> { const rs = await store.query(); }
    static async rdbResultRelease(store: rdb.RdbStore): Promise<void> { const rs = await store.query(); rs.close(); }
    static suspendDelayLeak(): void { const info = backgroundTaskManager.requestSuspendDelay('sync', () => {}); }
    static suspendDelayRelease(): void { const info = backgroundTaskManager.requestSuspendDelay('sync', () => {}); backgroundTaskManager.cancelSuspendDelay(info.requestId); }
    static async avSessionLeak(): Promise<void> { const s = await avSession.createAVSession({}, 'tag', 'audio'); }
    static async avSessionRelease(): Promise<void> { const s = await avSession.createAVSession({}, 'tag', 'audio'); await s.destroy(); }
    static async playerReleasedGuard(): Promise<number> {
        const player = await media.createAVPlayer();
        if (player.state === 'released') return 0;
        await player.release();
        return 1;
    }
    static resultClosedGuard(store: relationalStore.RdbStore): number {
        const rs = store.querySync();
        if (rs.isClosed) return 0;
        rs.close();
        return 1;
    }
    static resultOtherGuard(store: relationalStore.RdbStore, other: relationalStore.ResultSet): number {
        const rs = store.querySync();
        if (other.isClosed) return 0;
        rs.close();
        return 1;
    }
    static resultMethodGuard(store: relationalStore.RdbStore): number {
        const rs = store.querySync();
        if (!rs.isOpen()) return 0;
        rs.close();
        return 1;
    }
    static resultOtherMethodGuard(store: relationalStore.RdbStore, other: relationalStore.ResultSet): number {
        const rs = store.querySync();
        if (!other.isOpen()) return 0;
        rs.close();
        return 1;
    }
    static async resultAwaitArgRelease(store: relationalStore.RdbStore): Promise<void> {
        try { PlatformCases.consumeResult(await store.query()); } catch (error) {}
    }
    static async resultAwaitArgLeak(store: relationalStore.RdbStore): Promise<void> {
        try { PlatformCases.consumeResultWithoutClose(await store.query()); } catch (error) {}
    }
    static consumeResult(result: relationalStore.ResultSet): void {
        try { PlatformCases.consumeResultWithoutClose(result); } finally { result.close(); }
    }
    static consumeResultWithoutClose(_result: relationalStore.ResultSet): void {}
    static async resultFactory(store: relationalStore.RdbStore): Promise<relationalStore.ResultSet> {
        const result = await store.query();
        return result;
    }
    static resultFactoryThenClose(store: relationalStore.RdbStore): void {
        PlatformCases.resultFactory(store).then(result => result.close());
    }
    static resultFactoryThenLeak(store: relationalStore.RdbStore): void {
        PlatformCases.resultFactory(store).then(result => PlatformCases.consumeResultWithoutClose(result));
    }
    static async resultFactoryWithIndependentCatch(
        store: relationalStore.RdbStore, work: Promise<void>
    ): Promise<relationalStore.ResultSet> {
        try {
            return await store.query();
        } finally {
            await work.catch(() => {});
        }
    }
    static async resultFactoryCatchGuard(
        store: relationalStore.RdbStore, work: Promise<void>
    ): Promise<void> {
        const result = await PlatformCases.resultFactoryWithIndependentCatch(store, work);
        if (result !== undefined) {
            result.close();
        }
    }
    static resultLeak(store: relationalStore.RdbStore): void { const h = store.querySync();  }
    static resultRelease(store: relationalStore.RdbStore): void { const h = store.querySync(); h.close(); }
    static fileDescriptorAlias(): void { const file = fs.openSync('x'); const fd = file.fd; fs.closeSync(fd); }
    static fileReleaseFailureCaught(): void {
        const file = fs.openSync('x');
        try { fs.closeSync(file.fd); } catch (error) {}
    }
    static async fileReleaseFailureAwait(): Promise<void> {
        const file = await fs.open('x');
        try { await fs.close(file); } catch (error) {}
    }
    static fileCloseHelper(file: fs.File): void { fs.closeSync(file); }
    static fileCloseMiddle(file: fs.File): void { PlatformCases.fileCloseHelper(file); }
    static fileReleaseFailureFromHelper(): void {
        const file = fs.openSync('x');
        try { PlatformCases.fileCloseHelper(file); } catch (error) {}
    }
    static fileReleaseFailureFromMiddle(): void {
        const file = fs.openSync('x');
        try { PlatformCases.fileCloseMiddle(file); } catch (error) {}
    }
    static fileThrowBeforeCloseHelper(file: fs.File): void {
        throw new Error('before close');
    }
    static fileThrowBeforeCloseMiddle(file: fs.File): void { PlatformCases.fileThrowBeforeCloseHelper(file); }
    static fileFailReplacing(file: fs.File): fs.File { throw new Error('no assignment'); }
    static fileFailedReplacementKeepsHandle(): void {
        let file = fs.openSync('x');
        try { file = PlatformCases.fileFailReplacing(file); } catch (error) {}
        fs.closeSync(file);
    }
    static fileWrapperFailsBeforeClose(): void {
        const file = fs.openSync('x');
        try { PlatformCases.fileThrowBeforeCloseHelper(file); } catch (error) {}
    }
    static fileUnreachableClose(): void {
        const file = fs.openSync('x');
        throw new Error('before close');
        fs.closeSync(file);
    }
    static fileMiddleFailsBeforeClose(): void {
        const file = fs.openSync('x');
        try { PlatformCases.fileThrowBeforeCloseMiddle(file); } catch (error) {}
    }
    static fileReleaseFailureSkipsOther(): void {
        const first = fs.openSync('x');
        const second = fs.openSync('y');
        try { fs.closeSync(first); fs.closeSync(second); } catch (error) {}
    }
    static fileGuardedCatchFinally(): number {
        let file: fs.File | null = null;
        try {
            file = fs.openSync('x');
            fs.writeSync(file.fd, 'data');
            return 1;
        } catch (error) {
            return 0;
        } finally {
            if (file) fs.closeSync(file);
        }
    }

    static fileUnboundCatchFinally(): void {
        let fd = -1;
        try {
            const file = fs.openSync('x');
            fs.writeSync(file.fd, 'data');
            fs.closeSync(file);
        } catch (error) {
            return;
        } finally {
            if (fd !== -1) fs.closeSync(fd);
        }
    }

    static fileRetryCleanedInFinally(): void {
        for (let attempt = 0; attempt < 2; attempt++) {
            const file = fs.openSync('x');
            try {
                fs.writeSync(file.fd, 'data');
            } catch (error) {
                continue;
            } finally {
                fs.closeSync(file);
            }
        }
    }

    static fileRetryLeak(): void {
        for (let attempt = 0; attempt < 2; attempt++) {
            const file = fs.openSync('x');
            try {
                fs.writeSync(file.fd, 'data');
            } catch (error) {
                continue;
            }
            fs.closeSync(file);
        }
    }

    static callbackResultFinallyHelper(store: relationalStore.RdbStore, predicates: Object): Promise<boolean> {
        return new Promise<boolean>(resolve => {
            store.query(predicates, [], (err, result) => {
                try {
                    if (err) {
                        resolve(false);
                        return;
                    }
                    resolve(result?.rowCount > 0);
                } finally {
                    PlatformCases.closeCallbackResult(result);
                }
            });
        });
    }

    static closeCallbackResult(result: rdb.ResultSet | relationalStore.ResultSet | undefined): void {
        if (result && !result.isClosed) result.close();
    }

    static async httpRetryCleanedInFinally(): Promise<boolean> {
        for (let attempt = 0; attempt < 2; attempt++) {
            const request = http.createHttp();
            try {
                await request.request('https://example.test');
            } catch (error) {
                continue;
            } finally {
                request.destroy();
            }
            return true;
        }
        return false;
    }

    static async httpConditionalRetryCleanedInFinally(candidates: string[]): Promise<boolean> {
        for (const url of candidates) {
            const request = http.createHttp();
            try {
                await request.request(url);
                if (!url) {
                    continue;
                }
                if (url.length < 2) continue;
                return true;
            } catch (error) {
                // Network failure proceeds to the next candidate.
            } finally {
                request.destroy();
            }
        }
        return false;
    }

    static async httpConditionalRetryLeak(candidates: string[]): Promise<boolean> {
        for (const url of candidates) {
            const request = http.createHttp();
            try {
                await request.request(url);
                if (!url) {
                    continue;
                }
                if (url.length < 2) continue;
                request.destroy();
                return true;
            } catch (error) {
                // Network failure proceeds to the next candidate.
                request.destroy();
            }
        }
        return false;
    }

    static fileWorkCleanedInFinally(): void {
        const file = fs.openSync('x');
        try { fs.writeSync(file.fd, 'data'); } finally { fs.closeSync(file); }
    }
    static async fileReturnAwaitCleanedInFinally(): Promise<number> {
        const file = fs.openSync('x');
        try {
            return await fs.write(file.fd, 'data');
        } finally {
            fs.closeSync(file);
        }
    }

    static fileLoopEntryCleanedInFinally(): void {
        const file = fs.openSync('x');
        let i = 0;
        try {
            const count = fs.writeSync(file.fd, 'data');
            while (i < count) {
                i++;
                if (i === 2) break;
            }
        } finally {
            fs.closeSync(file);
        }
    }

    static fileWorkFailsBeforeClose(): void {
        const file = fs.openSync('x');
        try { fs.writeSync(file.fd, 'data'); fs.closeSync(file); } catch (error) {}
    }
    static fileAllocateAndWrite(): void {
        const file = fs.openSync('x');
        fs.writeSync(file.fd, 'data');
        fs.closeSync(file);
    }
    static fileFactoryWithWork(): fs.File {
        const file = fs.openSync('x');
        fs.writeSync(file.fd, 'data');
        return file;
    }
    static fileFactoryWorkCaller(): void {
        try {
            const file = PlatformCases.fileFactoryWithWork();
            fs.closeSync(file);
        } catch (error) {}
    }
    static fileCalleeAllocationFailsBeforeClose(): void {
        try { PlatformCases.fileAllocateAndWrite(); } catch (error) {}
    }
    static fileGuardedDescriptor(): void {
        let fd = -1;
        try { const file = fs.openSync('x'); fd = file.fd; }
        finally { if (fd >= 0) fs.closeSync(fd); }
    }
    static fileGuardedDescriptorReturn(): number {
        let fd = -1;
        try { const file = fs.openSync('x'); fd = file.fd; return 1; }
        finally { if (0 <= fd) fs.closeSync(fd); }
    }
    static fileGuardedDescriptorThrow(): void {
        let fd = -1;
        try { const file = fs.openSync('x'); fd = file.fd; throw new Error('failed'); }
        finally { if (fd > -1) fs.closeSync(fd); }
    }
    static fileInvalidDescriptorReturn(): void {
        const file = fs.openSync('x');
        const fd = file.fd;
        if (fd < 0) return;
        fs.closeSync(fd);
    }
    static fileDescriptorZeroLeak(): void {
        const file = fs.openSync('x');
        const fd = file.fd;
        if (fd > 0) fs.closeSync(fd);
    }
    static fileDescriptorTruthyLeak(): void {
        const file = fs.openSync('x');
        const fd = file.fd;
        if (fd) fs.closeSync(fd);
    }
    static fileDescriptorOverwritten(): void {
        const file = fs.openSync('x');
        let fd = file.fd;
        fd = -1;
        if (fd >= 0) fs.closeSync(fd);
    }
    static fileGuardedOtherObject(): void {
        const first = fs.openSync('x');
        const second = fs.openSync('y');
        if (second) fs.closeSync(second.fd);
    }
    static fileEarlyReturn(flag: boolean): number {
        const file = fs.openSync('x');
        if (flag) return 0;
        fs.closeSync(file);
        return 1;
    }
    static fileConditionalRelease(flag: boolean): void {
        const file = fs.openSync('x');
        if (flag) fs.closeSync(file.fd);
    }
    static fileGuardedObject(): void {
        let file: fs.File | null = null;
        try { file = fs.openSync('x'); }
        finally { if (file !== null) fs.closeSync(file); }
    }
    static fileGuardedTruthyObject(): void {
        const file = fs.openSync('x');
        if (file) fs.closeSync(file);
    }
    static async fileGuardedAwait(): Promise<void> {
        let file: fs.File | undefined = undefined;
        try { file = await fs.open('x'); }
        finally { if (file !== undefined) await fs.close(file); }
    }
    static sourceGuardedObject(): void {
        const source = image.createImageSource('x');
        if (source !== undefined) source.release();
    }
    static fileioGuardedDescriptor(): void {
        const fd = fileio.openSync('x');
        if (fd !== -1) fileio.closeSync(fd);
    }
    static fileioZeroLeak(): void {
        const fd = fileio.openSync('x');
        if (fd) fileio.closeSync(fd);
    }
    static fileWrongObject(): void { const first = fs.openSync('x'); const second = fs.openSync('y'); fs.closeSync(second.fd); }
    static async fileAwaitRelease(): Promise<void> { const file = await fs.open('x'); fs.closeSync(file.fd); }
    static async pixelAwaitRelease(): Promise<void> { const source = image.createImageSource('x'); const pixel = await source.createPixelMap(); pixel.release(); source.release(); }
    static pendingPlayer(): void { const promise = media.createAVPlayer(); }
    static resultThenRelease(store: relationalStore.RdbStore): void {
        store.query().then((result: relationalStore.ResultSet) => { result.close(); });
    }
    static resultThenLeak(store: relationalStore.RdbStore): void {
        store.query().then((result: relationalStore.ResultSet) => {});
    }
    static resultThenWrongObject(store: relationalStore.RdbStore): void {
        const other = store.querySync();
        store.query().then((result: relationalStore.ResultSet) => { other.close(); });
    }
    static resultCatchWrongObject(store: relationalStore.RdbStore): void {
        store.query().catch((error: relationalStore.ResultSet) => { error.close(); });
    }
    static fileCallbackRelease(): void {
        const file: fs.File = fs.openSync('x');
        Promise.resolve().then(() => { fs.writeSync(file.fd, 'data'); fs.closeSync(file.fd); });
    }
    static fileCallbackWrongObject(): void {
        const first: fs.File = fs.openSync('x');
        const second: fs.File = fs.openSync('y');
        Promise.resolve().then(() => { fs.closeSync(second.fd); });
    }
    static callbackPlayerRelease(): void {
        media.createAVPlayer((err, player) => { if (err) return; player.release(); });
    }
    static callbackPlayerLeak(): void {
        media.createAVPlayer((err, player) => { if (err) return; });
    }
    static callbackRecorderRelease(): void {
        media.createAVRecorder((err, recorder) => { if (err) return; recorder.release(); });
    }
    static callbackRecorderLeak(): void {
        media.createAVRecorder((err, recorder) => { if (err) return; });
    }
    static callbackVideoPlayerRelease(): void {
        media.createVideoPlayer((err, player) => { if (err) return; player.release(); });
    }
    static callbackVideoPlayerLeak(): void {
        media.createVideoPlayer((err, player) => { if (err) return; });
    }
    static callbackRendererRelease(options: Object): void {
        audio.createAudioRenderer(options, (err, renderer) => { if (err) return; renderer.release(); });
    }
    static callbackRendererLeak(options: Object): void {
        audio.createAudioRenderer(options, (err, renderer) => { if (err) return; });
    }
    static callbackCapturerRelease(options: Object): void {
        audio.createAudioCapturer(options, (err, capturer) => { if (err) return; capturer.release(); });
    }
    static callbackCapturerLeak(options: Object): void {
        audio.createAudioCapturer(options, (err, capturer) => { if (err) return; });
    }
    static callbackFileRelease(): void {
        fs.open('x', 0, (err, file) => { if (err) return; fs.closeSync(file.fd); });
    }
    static callbackFileLeak(): void {
        fs.open('x', 0, (err, file) => { if (err) return; });
    }
    static callbackFileioRelease(): void {
        fileio.open('x', 0, 0, (err, fd) => { if (err) return; fileio.closeSync(fd); });
    }
    static callbackFileioLeak(): void {
        fileio.open('x', 0, 0, (err, fd) => { if (err) return; });
    }
    static callbackPixelFactoryRelease(colors: ArrayBuffer, options: Object): void {
        image.createPixelMap(colors, options, (err, pixel) => { if (err) return; pixel.release(); });
    }
    static callbackPixelFactoryLeak(colors: ArrayBuffer, options: Object): void {
        image.createPixelMap(colors, options, (err, pixel) => { if (err) return; });
    }
    static callbackPixelSourceRelease(source: image.ImageSource): void {
        source.createPixelMap((err, pixel) => { if (err) return; pixel.release(); });
    }
    static callbackPixelSourceLeak(source: image.ImageSource): void {
        source.createPixelMap((err, pixel) => { if (err) return; });
    }
    static callbackResultRelease(store: relationalStore.RdbStore, predicates: Object): void {
        store.query(predicates, [], (err, result) => { if (err) return; result.close(); });
    }
    static callbackResultLeak(store: relationalStore.RdbStore, predicates: Object): void {
        store.query(predicates, [], (err, result) => { if (err) return; });
    }
    static callbackResultSqlRelease(store: relationalStore.RdbStore): void {
        store.querySql('select 1', (err, result) => { if (err) return; result.close(); });
    }
    static callbackResultSqlLeak(store: relationalStore.RdbStore): void {
        store.querySql('select 1', (err, result) => { if (err) return; });
    }
    static callbackRdbResultRelease(store: rdb.RdbStore, predicates: Object): void {
        store.query(predicates, [], (err, result) => { if (err) return; result.close(); });
    }
    static callbackRdbResultLeak(store: rdb.RdbStore, predicates: Object): void {
        store.query(predicates, [], (err, result) => { if (err) return; });
    }
    static callbackRdbResultSqlRelease(store: rdb.RdbStore): void {
        store.querySql('select 1', [], (err, result) => { if (err) return; result.close(); });
    }
    static callbackRdbResultSqlLeak(store: rdb.RdbStore): void {
        store.querySql('select 1', [], (err, result) => { if (err) return; });
    }
    static callbackAVSessionRelease(): void {
        avSession.createAVSession({}, 'tag', 'audio', (err, session) => { if (err) return; session.destroy(); });
    }
    static callbackAVSessionLeak(): void {
        avSession.createAVSession({}, 'tag', 'audio', (err, session) => { if (err) return; });
    }
    static callbackNamedRelease(release: boolean): void {
        const cleanup = (err: Error, player: media.AVPlayer) => {
            if (err !== null) return;
            if (release) player.release();
        };
        const alias = cleanup;
        media.createAVPlayer(alias);
    }
    static callbackIgnoredPlayer(): void {
        media.createAVPlayer(err => { if (err) return; });
    }
    static callbackOpaquePlayer(cleanup: (err: Error, player: media.AVPlayer) => void): void {
        media.createAVPlayer(cleanup);
    }
    static callbackConfiguredRelease(): void {
        media.createWithCallbacks((player, err) => { if (err) return; player.release(); }, () => {});
    }
    static callbackConfiguredLeak(): void {
        media.createWithCallbacks((player, err) => { if (err) return; }, () => {});
    }
    static callbackReassignedError(): void {
        media.createAVPlayer((err, player) => {
            err = new Error();
            if (err) return;
            player.release();
        });
    }
    static userApi(): void { const h = FakeHttp.createHttp(); }
}
class FakeHttp { static createHttp(): FakeHttp { return new FakeHttp(); } destroy(): void {} }
