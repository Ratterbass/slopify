package com.lukasbaxter.slopify.android.design.components

import android.app.AlertDialog
import android.app.DatePickerDialog
import android.content.Context
import android.graphics.Typeface
import android.text.InputType
import android.view.ViewGroup
import android.widget.ArrayAdapter
import android.widget.CheckBox
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.Spinner
import android.widget.TextView
import com.lukasbaxter.slopify.android.core.auth.Account
import com.lukasbaxter.slopify.android.design.L
import com.lukasbaxter.slopify.android.design.overlay.ToastCenter
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.booleanOrNull
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import java.text.DateFormat
import java.util.Calendar

/** Native counterpart to web ShareDialog. Creates a configured link before opening the OS chooser. */
object ShareOptionsDialog {
    private val expiryLabels = listOf(L("1 day"), L("7 days"), L("30 days"), L("90 days"), L("Custom date"))
    private val expiryDays = listOf(1, 7, 30, 90)

    fun present(context: Context, account: Account, kind: String, id: String, title: String, by: String?) {
        val prefs = account.prefs.value
        val defaults = prefs["shareDefaults"] as? JsonObject ?: JsonObject(emptyMap())
        val defaultDays = defaults.intValue("expiryDays") ?: 7
        val defaultDownload = defaults.booleanValue("allowDownload") ?: false
        val defaultOriginal = defaults.booleanValue("allowOriginal") ?: false
        val defaultPlays = defaults.intValue("maxPlays")?.toString().orEmpty()
        var expiresAt = System.currentTimeMillis() + defaultDays.coerceAtLeast(1) * 86_400_000L

        val density = context.resources.displayMetrics.density
        fun dp(value: Int) = (value * density).toInt()
        fun label(text: String, bold: Boolean = false) = TextView(context).apply {
            this.text = text
            textSize = if (bold) 17f else 14f
            if (bold) setTypeface(typeface, Typeface.BOLD)
            setPadding(0, dp(6), 0, dp(6))
        }
        fun field(hint: String, inputType: Int) = EditText(context).apply {
            this.hint = hint
            this.inputType = inputType
            setSingleLine(true)
            setPadding(dp(12), dp(8), dp(12), dp(8))
        }

        val content = LinearLayout(context).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(dp(20), dp(8), dp(20), dp(4))
            addView(label(title, bold = true))
            val subtitle = listOfNotNull(by?.takeIf { it.isNotBlank() }, L(when (kind) { "track" -> "Track"; "album" -> "Album"; else -> "Playlist" })).joinToString(" · ")
            addView(label(subtitle))
        }
        val expiryTitle = label(L("Link expires"), bold = true)
        content.addView(expiryTitle)
        val spinner = Spinner(context)
        spinner.adapter = ArrayAdapter(context, android.R.layout.simple_spinner_dropdown_item, expiryLabels)
        val initialIndex = expiryDays.indexOf(defaultDays).let { if (it >= 0) it else 4 }
        var previousExpiryPosition = initialIndex
        spinner.setSelection(initialIndex)
        content.addView(spinner, ViewGroup.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, dp(48)))
        val dateSummary = label(L("Expires on {date}", "date" to DateFormat.getDateInstance(DateFormat.MEDIUM).format(expiresAt)))
        content.addView(dateSummary)

        val allowDownload = CheckBox(context).apply { text = L("Allow downloads"); isChecked = defaultDownload }
        val allowOriginal = CheckBox(context).apply { text = L("Allow original quality"); isChecked = defaultOriginal }
        content.addView(allowDownload)
        content.addView(allowOriginal)

        val advancedToggle = TextView(context).apply {
            text = L("Advanced")
            setTypeface(typeface, Typeface.BOLD)
            setPadding(0, dp(12), 0, dp(8))
        }
        content.addView(advancedToggle)
        val advancedFields = LinearLayout(context).apply { orientation = LinearLayout.VERTICAL; visibility = android.view.View.GONE }
        val password = field(L("Password (optional)"), InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_PASSWORD)
        val plays = field(L("Play limit (optional)"), InputType.TYPE_CLASS_NUMBER).apply { setText(defaultPlays) }
        advancedFields.addView(password, ViewGroup.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, dp(48)))
        advancedFields.addView(plays, ViewGroup.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, dp(48)))
        content.addView(advancedFields)
        advancedToggle.setOnClickListener {
            advancedFields.visibility = if (advancedFields.visibility == android.view.View.VISIBLE) android.view.View.GONE else android.view.View.VISIBLE
        }
        val reset = TextView(context).apply {
            text = L("Reset")
            setPadding(0, dp(8), 0, dp(4))
            setOnClickListener {
                expiresAt = System.currentTimeMillis() + defaultDays.coerceAtLeast(1) * 86_400_000L
                spinner.setSelection(expiryDays.indexOf(defaultDays).let { if (it >= 0) it else 4 })
                allowDownload.isChecked = defaultDownload
                allowOriginal.isChecked = defaultOriginal
                plays.setText(defaultPlays)
                password.setText("")
                dateSummary.text = L("Expires on {date}", "date" to DateFormat.getDateInstance(DateFormat.MEDIUM).format(expiresAt))
            }
        }
        content.addView(reset)

        val scroll = ScrollView(context).apply { addView(content) }
        val dialog = AlertDialog.Builder(context)
            .setTitle(L("Share music"))
            .setView(scroll)
            .setNegativeButton(L("Close"), null)
            .setPositiveButton(L("Create link"), null)
            .create()
        spinner.onItemSelectedListener = object : android.widget.AdapterView.OnItemSelectedListener {
            override fun onNothingSelected(parent: android.widget.AdapterView<*>?) = Unit
            override fun onItemSelected(parent: android.widget.AdapterView<*>?, view: android.view.View?, position: Int, itemId: Long) {
                if (position == 4 && previousExpiryPosition != 4) {
                    val cal = Calendar.getInstance().apply { timeInMillis = expiresAt }
                    DatePickerDialog(context, { _, year, month, day ->
                        Calendar.getInstance().apply {
                            set(year, month, day, 23, 59, 59); set(Calendar.MILLISECOND, 999)
                            expiresAt = timeInMillis
                        }
                        dateSummary.text = L("Expires on {date}", "date" to DateFormat.getDateInstance(DateFormat.MEDIUM).format(expiresAt))
                    }, cal.get(Calendar.YEAR), cal.get(Calendar.MONTH), cal.get(Calendar.DAY_OF_MONTH)).apply {
                        datePicker.minDate = System.currentTimeMillis()
                    }.show()
                } else if (position != 4) {
                    expiresAt = System.currentTimeMillis() + expiryDays[position] * 86_400_000L
                    dateSummary.text = L("Expires on {date}", "date" to DateFormat.getDateInstance(DateFormat.MEDIUM).format(expiresAt))
                }
                previousExpiryPosition = position
            }
        }
        dialog.setOnShowListener {
            dialog.getButton(AlertDialog.BUTTON_POSITIVE).setOnClickListener {
                val maxPlays = plays.text.toString().trim().takeIf { it.isNotEmpty() }?.toIntOrNull()
                if (plays.text.isNotBlank() && (maxPlays == null || maxPlays < 1)) {
                    plays.error = L("Enter a number greater than zero")
                    return@setOnClickListener
                }
                dialog.getButton(AlertDialog.BUTTON_POSITIVE).isEnabled = false
                CoroutineScope(Dispatchers.Main).launch {
                    try {
                        val payload = buildJsonObject {
                            put("resourceType", kind); put("resourceId", id); put("expiresAt", expiresAt.toDouble())
                            put("allowDownload", allowDownload.isChecked); put("allowOriginal", allowOriginal.isChecked)
                            if (password.text.isNotBlank()) put("password", password.text.toString())
                            maxPlays?.let { put("maxPlays", it) }
                        }
                        val result = account.api.call<JsonObject>("POST", "api/shares", payload)
                        val shareUrl = result["url"]?.jsonPrimitive?.contentOrNull ?: error("Missing share URL")
                        val base = account.saved.value?.main?.trimEnd('/') ?: error("Missing server address")
                        val url = if (shareUrl.startsWith("http")) shareUrl else base + shareUrl
                        dialog.dismiss()
                        ShareSheet.present(context, url, TrackMenu.shareTitle(title, by))
                    } catch (_: Exception) {
                        dialog.getButton(AlertDialog.BUTTON_POSITIVE).isEnabled = true
                        ToastCenter.shared.show(L("Could not create the share"))
                    }
                }
            }
        }
        dialog.show()
    }

    private fun JsonObject.intValue(key: String): Int? = this[key]?.jsonPrimitive?.doubleOrNull?.toInt()
    private fun JsonObject.booleanValue(key: String): Boolean? = this[key]?.jsonPrimitive?.booleanOrNull
}
