package app.bro.browser.widget

import android.app.PendingIntent
import android.appwidget.AppWidgetManager
import android.appwidget.AppWidgetProvider
import android.content.Context
import android.content.Intent
import android.widget.RemoteViews
import app.bro.browser.MainActivity
import app.bro.browser.R

/** A search bar for the home screen, with voice, QR code and private-tab buttons. */
class SearchWidget : AppWidgetProvider() {
    override fun onUpdate(c: Context, m: AppWidgetManager, ids: IntArray) {
        fun open(action: String) = PendingIntent.getActivity(c, 0, Intent(c, MainActivity::class.java).setAction(action).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK), PendingIntent.FLAG_IMMUTABLE)
        val v = RemoteViews(c.packageName, R.layout.widget_search).apply {
            setOnClickPendingIntent(R.id.search, open(MainActivity.NEW_TAB))
            setOnClickPendingIntent(R.id.voice, open(MainActivity.VOICE))
            setOnClickPendingIntent(R.id.scan, open(MainActivity.SCAN))
            setOnClickPendingIntent(R.id.secret, open(MainActivity.NEW_PRIVATE_TAB))
        }
        m.updateAppWidget(ids, v)
    }
}
