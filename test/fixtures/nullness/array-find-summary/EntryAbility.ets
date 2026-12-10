import { AbilityConstant, UIAbility, Want } from '@kit.AbilityKit';

class Account {
  refresh(): void {}
}

export default class EntryAbility extends UIAbility {
  onCreate(_want: Want, _launchParam: AbilityConstant.LaunchParam): void {
    const accounts = [new Account()];
    accounts.find((_account: Account): boolean => false)!.refresh(); // Evidence requires a modeled predicate or an empty array.
    const empty: Account[] = [];
    empty.find((_account: Account): boolean => true)!.refresh(); // NPD_EXPECTED
    const indexed = [new Account()];
    indexed[1]!.refresh(); // NPD_EXPECTED

    const guarded = accounts.find((_account: Account): boolean => false);
    if (guarded) {
      guarded.refresh(); // NPD_NOT_EXPECTED
    }
  }
}
