import media from '@ohos.multimedia.media';
import avSession from '@ohos.multimedia.avsession';

export class MediaService {
    private static instance: MediaService | undefined = undefined;
    private avPlayer: media.AVPlayer | undefined = undefined;
    private session: avSession.AVSession | undefined = undefined;
    private abilityContext: Object | undefined = undefined;

    constructor(context: Object) {
        this.abilityContext = context;
        this.initAudioPlayer();
    }

    public static getInstance(context?: Object): MediaService {
        if (!MediaService.instance && context) {
            MediaService.instance = new MediaService(context);
        }
        return MediaService.instance!;
    }

    private initAudioPlayer(): void {
        media.createAVPlayer().then(async avPlayer => {
            if (avPlayer !== null) {
                this.avPlayer = avPlayer;
                this.createSession();
            }
        });
    }

    private async createSession(): Promise<void> {
        if (!this.abilityContext) {
            return;
        }
        this.session = await avSession.createAVSession(this.abilityContext, 'SESSION_NAME', 'audio');
        await this.session.activate();
    }

    public async release(): Promise<void> {
        if (this.avPlayer && this.session && this.abilityContext) {
            await this.avPlayer.release();
            this.session.destroy(() => {});
        }
    }
}
