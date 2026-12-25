package bloodchat

import android.accessibilityservice.AccessibilityService
import android.app.UiAutomation
import android.os.ParcelFileDescriptor
import android.view.View
import android.view.accessibility.AccessibilityEvent
import android.view.accessibility.AccessibilityManager
import androidx.test.platform.app.InstrumentationRegistry
import java.util.concurrent.CopyOnWriteArrayList

/** Does nothing, but while it is on, the app behaves as it does for someone with a screen reader. */
class Listening : AccessibilityService() {
    override fun onAccessibilityEvent(event: AccessibilityEvent?) = Unit
    override fun onInterrupt() = Unit
}

/** Gives `work` what a screen reader is told to say without being asked, as it happens. */
fun saidAloud(work: (List<String>) -> Unit) {
    val here = InstrumentationRegistry.getInstrumentation()
    // Without this flag a test turns every other service off.
    val phone = here.getUiAutomation(UiAutomation.FLAG_DONT_SUPPRESS_ACCESSIBILITY_SERVICES)
    fun shell(command: String) = ParcelFileDescriptor.AutoCloseInputStream(phone.executeShellCommand(command)).use { it.readBytes() }
    val said = CopyOnWriteArrayList<String>()
    phone.setOnAccessibilityEventListener { event ->
        val node = if (event.eventType == AccessibilityEvent.TYPE_WINDOW_CONTENT_CHANGED) event.source else null
        if (node?.liveRegion == View.ACCESSIBILITY_LIVE_REGION_POLITE) node.contentDescription?.let { said += it.toString() }
    }
    try {
        shell("settings put secure enabled_accessibility_services ${here.context.packageName}/${Listening::class.java.name}")
        shell("settings put secure accessibility_enabled 1")
        val manager = here.targetContext.getSystemService(AccessibilityManager::class.java)
        val until = System.nanoTime() + 10_000_000_000
        while (manager.getEnabledAccessibilityServiceList(-1).isEmpty()) { check(System.nanoTime() < until) { "the service didn't start" }; Thread.sleep(50) }
        work(said)
    } finally {
        phone.setOnAccessibilityEventListener(null)
        shell("settings delete secure enabled_accessibility_services")
        shell("settings put secure accessibility_enabled 0")
    }
}
