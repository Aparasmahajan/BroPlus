package app.bro.browser

import android.app.Application
import app.bro.browser.browser.Browser

class BroApp : Application() {
    override fun onTrimMemory(level: Int) {
        super.onTrimMemory(level)
        if (level >= TRIM_MEMORY_BACKGROUND) Browser.running?.trimMemory()
    }
}
