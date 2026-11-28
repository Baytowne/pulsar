//! Raises the user-volume slider's ceiling from 200% to 400%.
//!
//! The user popout builds its slider in a function that also formats "User
//! Volume". That function calls a slider builder which loads its maximum from
//! a 200.0 constant shared with unrelated code:
//!
//! ```text
//! movss xmm3, [rbx]          ; current value
//! movss xmm2, [rip + 200.0]  ; maximum
//! xorps xmm1, xmm1           ; minimum
//! call  slider
//! ```
//!
//! The shared constant stays as it is; the `movss xmm2` in those builders is
//! pointed at a 400.0 elsewhere in the image instead. Older label records next
//! to the value (`mov r8, 0x4348000000000000`, floor 0.0 then ceiling 200.0)
//! are raised too, so the text above the slider agrees.

use phoenix_hook::{
   image::Image,
   x86,
};

/// The label the user popout formats above the slider.
const LABEL: &[u8] = b"User Volume";
const F200: [u8; 4] = 200.0f32.to_le_bytes();
const F400: [u8; 4] = 400.0f32.to_le_bytes();
/// `mov r8, 0x4348000000000000`: f32 0.0, then f32 200.0.
const RECORD: [u8; 10] = [0x49, 0xB8, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x48, 0x43];
/// `movss xmm2, [rip + disp32]`, then `xorps xmm1, xmm1` and a `call`.
const LOAD_MAX: [u8; 4] = [0xF3, 0x0F, 0x10, 0x15];
const AFTER_LOAD: [u8; 4] = [0x0F, 0x57, 0xC9, 0xE8];

/// Patches every user-volume ceiling in `image`, returning how many it raised.
/// Zero means this build moved the slider somewhere this doesn't look.
pub fn install(image: &Image<'static>) -> usize {
   let mut raised = 0;
   for at in image.find_bytes(&RECORD) {
      // SAFETY: `prepare` writes before Discord's threads run, and this only
      // replaces an immediate.
      if unsafe { image.write_code(at + 6, &F400) }.is_ok() {
         raised += 1;
      }
   }
   let Some(four_hundred) = image.find_bytes(&F400).into_iter().next() else {
      log::warn!("volume: no 400.0 in the image to point the slider at");
      return raised;
   };
   let mut builders = std::collections::BTreeSet::new();
   for label in image.find_bytes(LABEL) {
      for reference in x86::literal_loads(image, label) {
         let caller = image.function_containing(reference.function).unwrap_or(reference.function);
         for callee in direct_calls(image, caller) {
            builders.insert(callee);
         }
      }
   }
   for builder in builders {
      raised += redirect_max(image, builder, four_hundred);
   }
   raised
}

/// Functions `func` calls directly that start exactly where the call lands.
fn direct_calls(image: &Image<'static>, func: usize) -> Vec<usize> {
   let Some((start, end)) = image.function_bounds(func) else {
      return Vec::new();
   };
   let Some(body) = image.read(start, end - start) else {
      return Vec::new();
   };
   let mut out = Vec::new();
   for i in 0..body.len().saturating_sub(5) {
      if body[i] != 0xE8 {
         continue;
      }
      let rel = i32::from_le_bytes(body[i + 1..i + 5].try_into().unwrap_or_default());
      let Some(target) = (start + i + 5).checked_add_signed(rel as isize) else {
         continue;
      };
      if image.function_bounds(target).is_some_and(|(s, _)| s == target) {
         out.push(target);
      }
   }
   out
}

/// Repoints each `movss xmm2, [200.0]` slider maximum in `func` at `target`.
fn redirect_max(image: &Image<'static>, func: usize, target: usize) -> usize {
   let Some((start, end)) = image.function_bounds(func) else {
      return 0;
   };
   let Some(body) = image.read(start, end - start).map(<[u8]>::to_vec) else {
      return 0;
   };
   let mut raised = 0;
   for i in 0..body.len().saturating_sub(12) {
      if body[i..i + 4] != LOAD_MAX || body[i + 8..i + 12] != AFTER_LOAD {
         continue;
      }
      let disp = i32::from_le_bytes(body[i + 4..i + 8].try_into().unwrap_or_default());
      let next = start + i + 8;
      let Some(loaded) = next.checked_add_signed(disp as isize) else {
         continue;
      };
      if image.read(loaded, 4) != Some(&F200[..]) {
         continue;
      }
      let Ok(new_disp) = i32::try_from(target as isize - next as isize) else {
         continue;
      };
      // SAFETY: as in `install`; a displacement inside one instruction.
      if unsafe { image.write_code(start + i + 4, &new_disp.to_le_bytes()) }.is_ok() {
         log::info!("volume: slider maximum at {:#x} now 400", start + i);
         raised += 1;
      }
   }
   raised
}
