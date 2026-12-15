fn main() {
    // Tauri's Windows resource library otherwise keeps the previous ICO on incremental builds.
    println!("cargo:rerun-if-changed=icons");
    tauri_build::build()
}
