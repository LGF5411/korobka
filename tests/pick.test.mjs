import assert from 'node:assert/strict';
import test from 'node:test';
import { pickInstaller } from '../scripts/lib/winget.mjs';

const ins = (InstallerUrl, Architecture, InstallerType, extra = {}) => ({ InstallerUrl, Architecture, InstallerType, ...extra });

test('своя разрядность важнее типа, msix важнее exe', () => {
  const m = { Installers: [ins('exe86', 'x86', 'msix'), ins('exe64', 'x64', 'exe'), ins('msix64', 'x64', 'msix')] };
  assert.equal(pickInstaller(m, 'x64').url, 'msix64');
  assert.equal(pickInstaller(m, 'x64', { type: 'exe' }).url, 'exe64');
  assert.equal(pickInstaller(m, 'x86').url, 'exe86');
});

test('установка для пользователя важнее разрядности, язык важнее всего', () => {
  const scope = { Installers: [ins('machine64', 'x64', 'exe', { Scope: 'machine' }), ins('user86', 'x86', 'exe', { Scope: 'user' })] };
  assert.equal(pickInstaller(scope, 'x64').url, 'user86');
  assert.equal(pickInstaller(scope, 'x64', { arch: 'x64' }).url, 'machine64');
  const lang = { Installers: [ins('de', 'x64', 'exe', { InstallerLocale: 'de-DE' }), ins('en', 'x64', 'exe', { InstallerLocale: 'en-US' }), ins('ru', 'x64', 'exe', { InstallerLocale: 'ru-RU' })] };
  assert.equal(pickInstaller(lang, 'x64').url, 'ru');
});

test('запрещённые для системы установщики пропускаются, у zip смотрим на вложенный тип', () => {
  const m = { Installers: [ins('x86', 'x86', 'portable', { UnsupportedOSArchitectures: ['x64'] })] };
  assert.equal(pickInstaller(m, 'x64'), null);
  assert.equal(pickInstaller(m, 'x86').url, 'x86');
  const zip = { NestedInstallerType: 'msi', Installers: [ins('exe', 'x64', 'exe', { NestedInstallerType: undefined }), ins('zip', 'x64', 'zip')] };
  assert.equal(pickInstaller(zip, 'x64').url, 'zip');
});
