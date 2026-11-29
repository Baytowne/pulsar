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
   raised += raise_audio_cap(image);
   raised
}

/// The volume Discord applies to a user's audio is clamped again where it is
/// set, in amplitude units, where 200% on the slider is about 199.5 and 400%
/// about 794:
///
/// ```text
/// xorps xmm1, xmm1
/// xorps xmm0, xmm0
/// maxss xmm0, xmm6           ; max(0, volume)
/// movss xmm6, [rip + 200.0]
/// minss xmm6, xmm0           ; min(200, volume)
/// ```
///
/// The 200.0 is shared with other code, so the load is pointed at a 2048.0
/// instead, the one nearest the 200.0 so it sits in the same constant pool.
const CLAMP_HEAD: [u8; 14] = [
   0x0F, 0x57, 0xC9, 0x0F, 0x57, 0xC0, 0xF3, 0x0F, 0x5F, 0xC6, 0xF3, 0x0F, 0x10, 0x35,
];
const CLAMP_TAIL: [u8; 4] = [0xF3, 0x0F, 0x5D, 0xF0];
const F2048: [u8; 4] = 2048.0f32.to_le_bytes();

fn raise_audio_cap(image: &Image<'static>) -> usize {
   let ceilings = image.find_bytes(&F2048);
   let mut raised = 0;
   for at in image.find_bytes(&CLAMP_HEAD) {
      let disp_at = at + CLAMP_HEAD.len();
      let next = disp_at + 4;
      if image.read(next, 4) != Some(&CLAMP_TAIL[..]) {
         continue;
      }
      let Some(disp) = image.read(disp_at, 4).and_then(|b| b.try_into().ok()).map(i32::from_le_bytes) else {
         continue;
      };
      let Some(loaded) = next.checked_add_signed(disp as isize) else {
         continue;
      };
      if image.read(loaded, 4) != Some(&F200[..]) {
         continue;
      }
      let Some(&ceiling) = ceilings.iter().min_by_key(|&&c| c.abs_diff(loaded)) else {
         log::warn!("volume: no 2048.0 in the image to raise the audio cap to");
         return raised;
      };
      let Ok(new_disp) = i32::try_from(ceiling as isize - next as isize) else {
         continue;
      };
      // SAFETY: as in `install`; a displacement inside one instruction.
      if unsafe { image.write_code(disp_at, &new_disp.to_le_bytes()) }.is_ok() {
         log::info!("volume: audio cap at {at:#x} now 2048");
         raised += 1;
      }
   }
   if raised == 0 {
      log::warn!("volume: no audio cap found, people stay at 200 pct loudness");
   }
   raised += raise_step_cap(image);
   raised
}

/// Nudging the slider with the arrow keys adds a step and then clamps the
/// result to 200, so it can't be nudged past 200 even with the track extended:
///
/// ```text
/// addss xmm6, [rip + 10.0]   ; one step
/// minss xmm6, [rip + 200.0]  ; and stopped at 200
/// ```
///
/// The clamp is pointed at the same 400.0 the slider maximum uses.
const STEP_ADD: [u8; 4] = [0xF3, 0x0F, 0x58, 0x35];
const STEP_MIN: [u8; 4] = [0xF3, 0x0F, 0x5D, 0x35];
const F10: [u8; 4] = 10.0f32.to_le_bytes();

fn raise_step_cap(image: &Image<'static>) -> usize {
   let four_hundreds = image.find_bytes(&F400);
   let mut raised = 0;
   for at in image.find_bytes(&STEP_ADD) {
      let add_disp = at + 4;
      let min_at = add_disp + 4;
      if image.read(min_at, 4) != Some(&STEP_MIN[..]) {
         continue;
      }
      let load = |disp_at: usize| -> Option<usize> {
         let disp = image.read(disp_at, 4).and_then(|b| b.try_into().ok()).map(i32::from_le_bytes)?;
         (disp_at + 4).checked_add_signed(disp as isize)
      };
      if load(add_disp).and_then(|a| image.read(a, 4)) != Some(&F10[..]) {
         continue;
      }
      let min_disp = min_at + 4;
      let Some(loaded) = load(min_disp) else {
         continue;
      };
      if image.read(loaded, 4) != Some(&F200[..]) {
         continue;
      }
      let Some(&ceiling) = four_hundreds.iter().min_by_key(|&&c| c.abs_diff(loaded)) else {
         continue;
      };
      let Ok(new_disp) = i32::try_from(ceiling as isize - min_disp as isize - 4) else {
         continue;
      };
      // SAFETY: as in `install`; a displacement inside one instruction.
      if unsafe { image.write_code(min_disp, &new_disp.to_le_bytes()) }.is_ok() {
         log::info!("volume: arrow-key step cap at {min_at:#x} now 400");
         raised += 1;
      }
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
