import { createPlaywrightDriver } from '../../src/drivers/playwright/driver.ts';
import type { DriverOptions } from '../../src/drivers/playwright/driver.ts';
import type { Driver } from '../../src/driver/types.ts';

// 测试用的真驱动：默认无头，跑测试时浏览器窗口不会弹到最前面、挡住人正在做的事。
// 要亲眼看浏览器（或复现只有有头才有的行为）时：E2K_TEST_HEADED=1 npm run test:browser。
export const testHeadless = (): boolean => process.env.E2K_TEST_HEADED !== '1';

export function createTestDriver(opts: DriverOptions = {}): Driver {
  return createPlaywrightDriver({ headless: testHeadless(), ...opts });
}
