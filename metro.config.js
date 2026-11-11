/**
 * Guard file, not a Metro configuration.
 *
 * The repository root is an npm-workspaces root, not an Expo project, but
 * `expo` is installed here (as a workspace dependency), so `npx expo start`
 * launched from this folder happily boots a phantom app with no entry point and
 * then fails with a misleading resolver error:
 *
 *   Unable to resolve "../../App" from "node_modules/expo/AppEntry.js"
 *
 * Expo resolves `metro.config.js` by walking up from the project root to the
 * Metro server root, so the app in apps/mobile picks this file up too. It must
 * therefore stay side-effect free for the real app: when Metro runs from
 * apps/mobile the working directory differs from this folder and nothing is
 * exported beyond an empty config.
 */
const path = require('path');

if (path.resolve(process.cwd()) === __dirname) {
  throw new Error(
    [
      'Refusing to start Metro at the repository root: this folder is the npm-workspaces root, not the Expo app.',
      'Start the dev server inside the app instead:',
      '',
      '  npm run mobile            # from this folder',
      '  npx expo start            # from apps/mobile',
      '  npx expo start --web      # browser',
    ].join('\n'),
  );
}

module.exports = {};
