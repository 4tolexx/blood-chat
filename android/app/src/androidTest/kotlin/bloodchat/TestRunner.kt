package bloodchat

import android.app.Application
import android.content.Context
import androidx.test.platform.app.InstrumentationRegistry
import androidx.test.runner.AndroidJUnitRunner
import kotlin.random.Random
import okhttp3.OkHttpClient

/** The app as it is, but each request comes from another address, because the server limits what one may do. */
class TestApplication : BloodChat() {
    override fun client(): OkHttpClient = super.client().newBuilder().addInterceptor {
        it.proceed(it.request().newBuilder().header("X-Forwarded-For", "10." + List(3) { Random.nextInt(256) }.joinToString(".")).build())
    }.build()
}

class TestRunner : AndroidJUnitRunner() {
    override fun newApplication(loader: ClassLoader, name: String, context: Context): Application =
        super.newApplication(loader, TestApplication::class.java.name, context)
}

val app: App get() = (InstrumentationRegistry.getInstrumentation().targetContext.applicationContext as BloodChat).app

fun someName() = "t" + List(16) { "abcdefghijklmnopqrstuvwxyz0123456789".random() }.joinToString("")
