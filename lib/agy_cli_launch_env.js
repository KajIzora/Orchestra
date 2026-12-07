'use strict';
// Every launch of the agy CLI binary by Orchestra (the capture kit's sessions and live tests, the version reads, the
// auto-context summaries) holds the installed build: AGY_CLI_DISABLE_AUTO_UPDATE set to the word true (the CLI
// reads no other value). A self-update in the middle of a capture would change the build a recording claims, and
// an Orchestra-started summary run is not the user's own session to update. The user's own agy sessions are
// untouched.
const AGY_CLI_LAUNCH_ENV = Object.freeze({ AGY_CLI_DISABLE_AUTO_UPDATE: 'true' });
// The same, as a shell command prefix (a command line run by a login shell in Terminal.app or by expect inherits
// nothing from this process).
const AGY_CLI_ENV_PREFIX = 'AGY_CLI_DISABLE_AUTO_UPDATE=true ';
module.exports = { AGY_CLI_LAUNCH_ENV, AGY_CLI_ENV_PREFIX };
