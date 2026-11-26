// `npm run package:jetbrains`: tests the plugin, checks its coverage, and builds the plugin
// and the program for brain's end-to-end test, with the Gradle wrapper of this folder.
// A script of its own, because the wrapper is a .bat file on Windows and a shell script elsewhere.
import { execFileSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const folder = dirname(fileURLToPath(import.meta.url));
const tasks = ['test', 'koverVerify', 'buildPlugin', 'e2eJar'];

if (process.platform === 'win32') {
  // A .bat file runs only through cmd.exe. With /s, cmd takes the outer quotes off and keeps those around the path, which may have blanks.
  execFileSync('cmd.exe', ['/d', '/s', '/c', `""${join(folder, 'gradlew.bat')}" ${tasks.join(' ')}"`], { cwd: folder, stdio: 'inherit', windowsVerbatimArguments: true });
} else {
  // Through sh, so that it runs even where the wrapper lost its executable bit.
  execFileSync('sh', [join(folder, 'gradlew'), ...tasks], { cwd: folder, stdio: 'inherit' });
}
