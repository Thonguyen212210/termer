const os = require('os');
const path = require('path');

const home = os.homedir();
const base = path.join(home, '.agentterm');

module.exports = {
  home,
  base,
  bin: path.join(base, 'bin'),
  quota: path.join(base, 'quota'),
  sessions: path.join(base, 'sessions'),
  state: path.join(base, 'state.json'),
  controlSockets: path.join(base, 'cm'),
  origStatusline: path.join(base, 'orig-statusline'),
  nightlog: path.join(base, 'nightlog'),
  resources: path.join(__dirname, '..', '..', 'resources'),
};
