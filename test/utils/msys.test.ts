import { describe, expect, it } from 'bun:test';
import { fromMsysEndpoint, fromMsysPath, msysRoots } from '../../src/utils/msys.js';
import { runCommand } from '../../src/commands/run.js';
import { inspectCommand } from '../../src/commands/inspect.js';
import { runsGetCommand } from '../../src/commands/runs/get.js';
import { skillGetCommand } from '../../src/commands/skill/get.js';

const gitBash = {
  platform: 'win32' as const,
  env: { MSYSTEM: 'MINGW64', SHELL: 'D:\\Tools\\Git\\usr\\bin\\bash.exe' },
};

describe('fromMsysEndpoint', () => {
  it('undoes Git Bash rewriting -e /path under the default install dir', () => {
    const ctx = { platform: 'win32' as const, env: {} };
    expect(fromMsysEndpoint('C:/Program Files/Git/web/scrape/markdown', ctx)).toBe('/web/scrape/markdown');
    expect(fromMsysEndpoint('C:\\Program Files\\Git\\web\\scrape', ctx)).toBe('/web/scrape');
  });

  it('uses the root from SHELL or EXEPATH', () => {
    expect(fromMsysEndpoint('D:/Tools/Git/x/user-tweets', gitBash)).toBe('/x/user-tweets');
    const exe = { platform: 'win32' as const, env: { EXEPATH: 'E:\\Git' } };
    expect(fromMsysEndpoint('e:/git/free/fetch', exe)).toBe('/free/fetch');
  });

  it('leaves real endpoints and other platforms alone', () => {
    expect(fromMsysEndpoint('/web/scrape', gitBash)).toBe('/web/scrape');
    expect(fromMsysEndpoint('C:/Program Files/Git/web', { platform: 'linux', env: {} })).toBe('C:/Program Files/Git/web');
  });

  it('fails with the fix when the rewrite root is unknown', () => {
    expect(() => fromMsysEndpoint('Q:/Elsewhere/web/scrape', { platform: 'win32', env: {} })).toThrow(/MSYS_NO_PATHCONV=1/);
  });
});

describe('fromMsysPath', () => {
  const tmp = () => 'C:\\Users\\me\\AppData\\Local\\Temp';

  it('maps /c/... to the drive', () => {
    expect(fromMsysPath('/c/Users/me/out.json', gitBash, tmp)).toBe('C:/Users/me/out.json');
    expect(fromMsysPath('/f', gitBash, tmp)).toBe('F:/');
  });

  it('maps /tmp to the Windows temp dir', () => {
    expect(fromMsysPath('/tmp/out.json', gitBash, tmp)).toBe('C:/Users/me/AppData/Local/Temp/out.json');
  });

  it('resolves . and .. before picking the mount, as MSYS does', () => {
    expect(fromMsysPath('/./c/Users/me/in.json', gitBash, tmp)).toBe('C:/Users/me/in.json');
    expect(fromMsysPath('/./tmp/out.json', gitBash, tmp)).toBe('C:/Users/me/AppData/Local/Temp/out.json');
    expect(fromMsysPath('/home/../c/x.json', gitBash, tmp)).toBe('C:/x.json');
  });

  it('maps /tmp to TMP before TEMP, as Git Bash mounts it', () => {
    const env = { ...gitBash.env, TMP: 'C:\\Temp\\tmp', TEMP: 'C:\\Temp\\temp' };
    expect(fromMsysPath('/tmp/out.json', { ...gitBash, env })).toBe('C:/Temp/tmp/out.json');
  });

  it('maps other absolute paths under the MSYS root', () => {
    expect(fromMsysPath('/home/me/out.json', gitBash, tmp)).toBe('D:/Tools/Git/home/me/out.json');
  });

  it('leaves relative, Windows and UNC paths, and non-MSYS shells, alone', () => {
    for (const p of ['out.json', './a/b.json', 'C:/Users/me/x.json', '//server/share/x']) {
      expect(fromMsysPath(p, gitBash, tmp)).toBe(p);
    }
    expect(fromMsysPath('/tmp/x', { platform: 'win32', env: {} }, tmp)).toBe('/tmp/x');
    expect(fromMsysPath('/tmp/x', { platform: 'linux', env: { MSYSTEM: 'MINGW64' } }, tmp)).toBe('/tmp/x');
  });
});

describe('msysRoots', () => {
  it('prefers EXEPATH, then SHELL, then the default dirs', () => {
    expect(msysRoots({ EXEPATH: 'E:\\Git\\', SHELL: 'D:\\msys64\\usr\\bin\\bash' }).slice(0, 3))
      .toEqual(['E:/Git', 'D:/msys64', 'C:/Program Files/Git']);
  });
});

describe('commands normalise Git Bash arguments', () => {
  const handler = (cmd: { getOption: (n: string) => { value?: unknown } | undefined }, name: string) =>
    cmd.getOption(name)?.value;
  it('wires -e, -o, --save and -f', () => {
    expect(handler(runCommand, 'endpoint')).toBeFunction();
    expect(handler(inspectCommand, 'endpoint')).toBeFunction();
    for (const name of ['output', 'save', 'input-file']) expect(handler(runCommand, name)).toBeFunction();
    for (const name of ['output', 'save']) expect(handler(runsGetCommand, name)).toBeFunction();
    expect(handler(skillGetCommand, 'output')).toBeFunction();
  });
});
