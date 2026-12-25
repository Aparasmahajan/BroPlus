package app.bro.browser.widget

import android.service.quicksettings.Tile
import android.service.quicksettings.TileService
import app.bro.browser.browser.Browser

/** "Hide Bro" in the phone's quick settings: the boss key, from anywhere. */
class HideTile : TileService() {
    override fun onStartListening() {
        qsTile?.run { state = if (Browser.running == null) Tile.STATE_UNAVAILABLE else Tile.STATE_INACTIVE; updateTile() }
    }

    override fun onClick() {
        Browser.running?.bossKey()
    }
}
