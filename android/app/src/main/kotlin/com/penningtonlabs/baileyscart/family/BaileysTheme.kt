package com.penningtonlabs.baileyscart.family

import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.ui.graphics.Color

/*
 * BC-UX-01 (PL decision): one forest-green colour scheme for the whole app. Colours only; layouts
 * outside the shopping screens are unchanged. The brand green #218B13 stays in the bulldog artwork
 * and the website; the darker forest green carries text-on-colour with at least 4.5:1 contrast.
 */
internal object BaileysColors {
    val Forest = Color(0xFF1E5631)
    val ForestDark = Color(0xFF143D22)
    val ForestTint = Color(0xFFD3E8D4)
    val Mint = Color(0xFFEEF5EC)
    val Ground = Color(0xFFF4F7F2)
    val Line = Color(0xFFDCE5DA)
    val Ink = Color(0xFF1A2B1F)
    val InkMuted = Color(0xFF4A6450)
}

private val Scheme = lightColorScheme(
    primary = BaileysColors.Forest,
    onPrimary = Color.White,
    primaryContainer = BaileysColors.ForestTint,
    onPrimaryContainer = BaileysColors.ForestDark,
    secondary = BaileysColors.InkMuted,
    onSecondary = Color.White,
    secondaryContainer = BaileysColors.Mint,
    onSecondaryContainer = BaileysColors.ForestDark,
    background = BaileysColors.Ground,
    onBackground = BaileysColors.Ink,
    surface = Color.White,
    onSurface = BaileysColors.Ink,
    surfaceVariant = BaileysColors.Mint,
    onSurfaceVariant = BaileysColors.InkMuted,
    surfaceContainer = Color.White,
    surfaceContainerLow = BaileysColors.Ground,
    outline = Color(0xFF6F8A73),
    outlineVariant = BaileysColors.Line,
)

@Composable
fun BaileysTheme(content: @Composable () -> Unit) {
    MaterialTheme(colorScheme = Scheme, content = content)
}
