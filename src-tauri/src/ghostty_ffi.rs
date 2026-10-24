//! FFI para o shim C do libghostty (`ghostty_shim.m`).
//!

//!

#![cfg(all(target_os = "macos", ghostty_linked))]

use std::os::raw::{c_char, c_void};

pub type AthenaSurface = *mut c_void;

#[allow(dead_code)]
extern "C" {
    pub fn athena_ghostty_ensure_app() -> bool;
    pub fn athena_ghostty_surface_new(
        nsview: *mut c_void,
        cwd: *const c_char,
        command: *const c_char,
        scale_factor: f64,
    ) -> AthenaSurface;
    pub fn athena_ghostty_surface_set_frame(surface: AthenaSurface, x: f64, y: f64, w: f64, h: f64);
    pub fn athena_ghostty_surface_set_hidden(surface: AthenaSurface, hidden: bool);
    pub fn athena_ghostty_surface_set_size(surface: AthenaSurface, width_px: u32, height_px: u32);
    pub fn athena_ghostty_surface_set_content_scale(surface: AthenaSurface, x: f64, y: f64);
    pub fn athena_ghostty_surface_set_focus(surface: AthenaSurface, focused: bool);
    pub fn athena_ghostty_surface_process_exited(surface: AthenaSurface) -> bool;
    pub fn athena_ghostty_surface_draw(surface: AthenaSurface);
    pub fn athena_ghostty_surface_free(surface: AthenaSurface);
    pub fn athena_ghostty_app_tick();
    pub fn athena_ghostty_kill_all();
    pub fn athena_ghostty_surface_send_text(
        surface: AthenaSurface,
        utf8: *const c_char,
        len: usize,
    );
    pub fn athena_ghostty_surface_read_screen(
        surface: AthenaSurface,
        out: *mut c_char,
        cap: usize,
    ) -> usize;
    pub fn athena_ghostty_draw_count() -> u64;
    pub fn athena_ghostty_test_ime_compose(
        surface: AthenaSurface,
        marked: *const c_char,
        final_: *const c_char,
    ) -> bool;
    pub fn athena_ghostty_test_type_key(
        surface: AthenaSurface,
        characters: *const c_char,
        keycode: u16,
    ) -> bool;
    pub fn athena_ghostty_test_last_key_text() -> *const c_char;
    pub fn athena_ghostty_test_last_key_composing() -> bool;
}
