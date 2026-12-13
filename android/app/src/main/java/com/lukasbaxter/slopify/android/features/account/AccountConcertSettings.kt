package com.lukasbaxter.slopify.android.features.account

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.lukasbaxter.slopify.android.app.LocalAppModel
import com.lukasbaxter.slopify.android.core.api.artistTourPreferences
import com.lukasbaxter.slopify.android.core.api.saveArtistTourPreferences
import com.lukasbaxter.slopify.android.core.api.setTourArtistMuted
import com.lukasbaxter.slopify.android.core.api.trackedTourArtists
import com.lukasbaxter.slopify.android.core.model.ArtistTourPreferences
import com.lukasbaxter.slopify.android.core.model.TrackedTourArtists
import com.lukasbaxter.slopify.android.design.L
import com.lukasbaxter.slopify.android.design.overlay.ToastCenter
import com.lukasbaxter.slopify.android.design.theme.LocalTheme
import kotlinx.coroutines.launch

@Composable
internal fun AccountConcertSettings() {
    val app = LocalAppModel.current
    val scope = rememberCoroutineScope()
    val theme = LocalTheme.current
    var settings by remember { mutableStateOf(ArtistTourPreferences()) }
    var tracked by remember { mutableStateOf(TrackedTourArtists()) }
    var city by remember { mutableStateOf("") }
    var country by remember { mutableStateOf("") }
    var radius by remember { mutableStateOf("100") }
    LaunchedEffect(app.account.user.value?.id) {
        settings = runCatching { app.account.api.artistTourPreferences() }.getOrDefault(ArtistTourPreferences())
        city = settings.city.orEmpty(); country = settings.countryCode.orEmpty(); radius = settings.radiusKm.toString()
        tracked = runCatching { app.account.api.trackedTourArtists() }.getOrDefault(TrackedTourArtists())
    }
    AccountSettingsHeading(L("Concerts"))
    Text(L("Choose a city or country to see dates for artists you follow or have liked. Your location stays private to your account."), fontSize = 12.sp, color = theme.fgSub, modifier = Modifier.padding(horizontal = 16.dp, vertical = 4.dp))
    OutlinedTextField(city, { city = it }, label = { Text(L("City")) }, singleLine = true, modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 4.dp))
    OutlinedTextField(country, { country = it.take(2).uppercase() }, label = { Text(L("Country code (for example DE)")) }, singleLine = true, modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 4.dp))
    TourSwitch(L("Show upcoming concerts"), settings.enabled) { settings = settings.copy(enabled = it) }
    TourSwitch(L("Show events worldwide"), settings.worldwide) { settings = settings.copy(worldwide = it) }
    if (!settings.worldwide) OutlinedTextField(radius, { radius = it.filter(Char::isDigit).take(4) }, label = { Text(L("Radius (km)")) }, singleLine = true, modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 4.dp))
    TourSwitch(L("Include artists I follow"), settings.includeFollows) { settings = settings.copy(includeFollows = it) }
    TourSwitch(L("Include artists from liked tracks"), settings.includeLikedTracks) { settings = settings.copy(includeLikedTracks = it) }
    TourSwitch(L("Include artists from liked albums"), settings.includeLikedAlbums) { settings = settings.copy(includeLikedAlbums = it) }
    TourSwitch(L("Include featured artists"), settings.includeFeatured) { settings = settings.copy(includeFeatured = it) }
    AccountSettingsRow(L("Save concert settings"), L("Used for your Upcoming concerts shelf"), chevron = false) {
        scope.launch {
            runCatching { app.account.api.saveArtistTourPreferences(settings.copy(city = city.trim().ifEmpty { null }, countryCode = country.trim().ifEmpty { null }, radiusKm = radius.toIntOrNull() ?: settings.radiusKm)) }
                .onSuccess { settings = it; ToastCenter.shared.show(L("Concert settings saved")) }
                .onFailure { ToastCenter.shared.show(L("Could not save settings: {error}", "error" to (it.message ?: ""))) }
        }
    }
    if (tracked.items.isNotEmpty()) {
        Text(L("Hidden artists"), fontSize = 14.sp, color = theme.fgSub, modifier = Modifier.padding(start = 16.dp, top = 14.dp))
        tracked.items.forEach { artist ->
            val muted = artist.id in tracked.muted
            AccountSettingsRow(artist.name, if (muted) L("Muted · tap to show concerts") else L("Tap to hide concerts"), chevron = false) {
                scope.launch {
                    runCatching { app.account.api.setTourArtistMuted(artist.id, !muted) }
                        .onSuccess { tracked = tracked.copy(muted = if (muted) tracked.muted - artist.id else tracked.muted + artist.id) }
                        .onFailure { ToastCenter.shared.show(L("Could not update artist")) }
                }
            }
        }
    }
}

@Composable
private fun TourSwitch(label: String, checked: Boolean, onChange: (Boolean) -> Unit) {
    val theme = LocalTheme.current
    Row(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 5.dp), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.SpaceBetween) {
        Text(label, fontSize = 14.sp, color = theme.fg)
        Switch(checked = checked, onCheckedChange = onChange)
    }
}
