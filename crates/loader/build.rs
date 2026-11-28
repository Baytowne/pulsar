#[path = "winres.rs"] mod winres;

fn main() {
   winres::embed(
      winres::Kind::Dll,
      "phoenix.dll",
      "Pulsar runtime for Discord Phoenix",
      None,
   );
}
