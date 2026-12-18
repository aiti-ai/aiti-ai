fn main() {
    // The macOS executable needs its Info.plist in __TEXT,__info_plist: a bare
    // `cargo build` binary has no app bundle, and without that section ATS blocks
    // http:// pages entirely (the webview never issues the request). Embedding
    // keeps stdio/exit codes intact for the npm launcher (an .app bundle launched
    // via `open` cannot forward stdin).
    //
    // `tauri::generate_context!` already embeds integrations/aiti-desktop-widget/
    // Info.plist for macOS targets; adding a `-sectcreate` here as well made the
    // link fail with "symbol _EMBED_INFO_PLIST is already defined" (first macOS
    // build, 2026-12-18). Verify the section after a build:
    //   otool -s __TEXT __info_plist <binary>
    println!("cargo:rerun-if-changed=Info.plist");
    tauri_build::build()
}
