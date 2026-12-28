// The server part of the OpenCode plugin. It does nothing itself: OpenCode only
// updates plugins on its own when its server loads them, and the terminal then
// loads the TUI part along with it.
import { Plugin } from '@opencode/plugin'

export default Plugin.define({
  id: 'desyncdotdev.statusline',
  setup() {},
})
