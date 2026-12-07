import { AddonActivityService } from './addonActivity';
import type { ContentServiceClientPort } from './contentServiceClient';
import { HearthJobsStore } from './hearthJobs.svelte';
import type { LibraryModel, LibraryModelLease } from './libraryModel.svelte';
import type { ConnectionsView } from './libraryServiceProtocol';
import type { TitleRef } from './libraryServiceProtocol';
import { libraryUpdateRequired } from './libraryUpdateRequired';
import { profilePolicy, type ProfilePolicy } from './profilePolicy';
import { SessionServices } from './sessionServices.svelte';

export type HouseholdIdentity =
  | {
      readonly kind: 'legacy';
      readonly libraryKey: string | null;
      /** False until the explicit, backed-up split has committed. This slice never changes it. */
      readonly configurationOnly: false;
    }
  | {
      readonly kind: 'profiles';
      readonly libraryKey: string;
      readonly configurationOnly: true;
    };

/**
 * Household-owned authority and provider lifetime. In today's compatibility topology the one mixed library model
 * is shared with Owner; the boundary lets a future directory keep this session while replacing ProfileSession.
 */
export class HouseholdSession {
  readonly services: SessionServices;
  readonly policy: ProfilePolicy | null;
  readonly addonActivity = new AddonActivityService();
  readonly hearthJobs = new HearthJobsStore();
  readonly #model: LibraryModel | null;
  #closed = false;
  #foregroundReady = false;
  #identity: HouseholdIdentity;

  constructor(
    identity: HouseholdIdentity,
    model: LibraryModel | null,
    readonly content: ContentServiceClientPort,
    private readonly closeWorkerServices: () => void = () => {},
  ) {
    this.#identity = identity;
    this.#model = model;
    this.policy = profilePolicy(model);
    this.services = new SessionServices(model, content);
  }

  get identity(): HouseholdIdentity {
    return this.#identity;
  }

  /** Promote the already-open control log only after wire 5 yielded a validated committed directory. */
  commitProfiles(libraryKey: string): void {
    if (
      this.#identity.kind !== 'legacy' ||
      this.#identity.libraryKey !== libraryKey ||
      this.#identity.configurationOnly
    )
      throw new Error('Household topology cannot be promoted from this model');
    this.#identity = { kind: 'profiles', libraryKey, configurationOnly: true };
  }

  ownsModel(model: LibraryModel | null): boolean {
    return model === this.#model;
  }

  /** Household Settings remain on the retained control log after Owner activity moves to a profile library. */
  ownerSettingsModel(): LibraryModel | null {
    return this.#model;
  }

  /** Household security settings stay on the control log after Owner activity moves to its own library. */
  controlConnections(): LibraryModelLease<ConnectionsView> {
    if (!this.#model) throw new Error('Profiles require an open household control library');
    return this.#model.connections();
  }

  /** Verify the household-owned Owner PIN without exposing the control model to profile activity code. */
  async verifyParentalPin(pin: string): Promise<boolean> {
    return (await this.#model?.verifyParentalPin(pin)) ?? false;
  }

  /**
   * Give a profile library the preferences an older household still holds that it has not decided (profiles-v1
   * §6.3). The household's values are read and handed over here, never lent to the profile.
   */
  async seedProfilePreferences(
    profile: LibraryModel,
    current: () => boolean = () => true,
  ): Promise<void> {
    if (!this.#model || profile === this.#model) return;
    await this.#model.ready;
    await profile.ready;
    const preferences = await this.#model.rawPreferences();
    // Reading household preferences can outlive the profile transition that requested it. Check immediately before
    // the synchronous command handoff so a replacement/disposal never commands the model it just retired.
    if (!current()) return;
    await profile.seedPreferences(preferences);
  }

  /** Change a Kid's content policy; the household control model owns the directory, the Owner PIN authorizes it. */
  async setKidPolicy(
    profile: string,
    policy: { maximumAge: number | null; unknownRatings: 'allow' | 'block' },
    pin: string,
  ): Promise<boolean> {
    if (!this.#model) return false;
    await this.#model.setKidPolicy(profile, policy, pin);
    return true;
  }

  async setKidTitleApproval(
    profile: string,
    title: TitleRef,
    allow: boolean,
    pin: string,
  ): Promise<boolean> {
    if (!this.#model) return false;
    await this.#model.setKidTitleApproval(profile, title, allow, pin);
    return true;
  }

  async createKidProfile(name: string, maximumAge: number, pin: string, operationId: string) {
    if (!this.#model) throw new Error('the household control library is unavailable');
    return this.#model.createKidProfile(name, maximumAge, pin, operationId);
  }

  async acknowledgeKidProfile(receipt: string, operationId: string): Promise<void> {
    if (!this.#model) throw new Error('the household control library is unavailable');
    await this.#model.acknowledgeKidProfile(receipt, operationId);
  }

  async resumeKidProfileCreation() {
    if (!this.#model) throw new Error('the household control library is unavailable');
    return this.#model.resumeKidProfileCreation();
  }

  /** Set the household's Owner PIN; true once den-edge holds it, so every device asks for it. */
  async setParentalPin(pin: string): Promise<boolean> {
    if (!this.#model) return false;
    return (await this.#model.setParentalPin(null, pin)).delivery === 'synced';
  }

  get updateRequired(): boolean {
    return libraryUpdateRequired(this.#model) || this.hearthJobs.updateRequired;
  }

  configureServices(): void {
    if (this.#model && this.#model.connection !== 'ready') return;
    this.services.configure(this.#model?.runtime.value);
  }

  foreground(): void {
    if (this.#foregroundReady || this.#closed) return;
    this.#foregroundReady = true;
    this.services.foregroundReady();
    void this.#model?.foregroundReady().catch(() => {});
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.addonActivity.close();
    this.hearthJobs.close();
    this.services.stop();
    this.#model?.close();
    this.closeWorkerServices();
  }
}
