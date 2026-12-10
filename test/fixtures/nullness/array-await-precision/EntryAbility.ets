import { AbilityConstant, UIAbility, Want } from '@kit.AbilityKit';

class Account {
  refresh(): void {
  }
}

class DeviceWindow {
  getWindowProperties(): void {
  }
}

function loadWindow(): Promise<DeviceWindow> {
  return Promise.resolve(new DeviceWindow());
}

function getDeviceWindow(): Promise<DeviceWindow | null> {
  return loadWindow().catch(() => null);
}

async function loadNullableAccount(): Promise<Account | null> {
  return null;
}

async function loadSafeAccount(): Promise<Account> {
  return new Account();
}

export default class EntryAbility extends UIAbility {
  async run(): Promise<void> {
    const nullableAccount = await loadNullableAccount();
    nullableAccount!.refresh(); // Outside synchronous nullness scope.

    const safeAccount = await loadSafeAccount();
    safeAccount.refresh(); // NPD_NOT_EXPECTED: non-null await result
  }

  onCreate(want: Want, launchParam: AbilityConstant.LaunchParam): void {
    const accounts: Array<Account | null> = [null, new Account()];
    accounts[0]!.refresh(); // ArkIR lowers this receiver to a temporary without a matching source path.
    const firstAccount = accounts[0];
    firstAccount!.refresh(); // NPD_EXPECTED: the named receiver is mapped to source.
    accounts[1]!.refresh(); // NPD_NOT_EXPECTED: distinct non-null element
    getDeviceWindow().then((data: DeviceWindow | null) => {
      data!.getWindowProperties(); // Outside synchronous nullness scope.
    });
    this.run();
  }
}
