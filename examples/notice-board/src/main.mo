/// A notice board, set up by whoever deploys it.
///
/// The example canister for bundle customizations: `icp_customize.yaml` beside
/// the manifest asks for the board's title, how many notes it holds and an
/// announcement, and each answer reaches the canister a different way. See the
/// README next to this project.

import List "mo:core/List";
import Runtime "mo:core/Runtime";
import Api "mixins/Api";
import Types "types";

actor class Board(init : Types.Init) {
  let seeded : List.List<Types.Note> = List.empty();
  let posted : List.List<Types.Note> = List.empty();

  // An environment variable is a canister setting, not part of the state, so
  // it is read again each time the code is installed or upgraded rather than
  // kept: a deployment applies settings before it installs, which is what
  // makes the value it was just given the one read here. An empty value is no
  // announcement.
  transient let announcement : ?Text = switch (Runtime.envVar<system>("ANNOUNCEMENT")) {
    case (?text) { if (text == "") { null } else { ?text } };
    case (null) { null };
  };

  include Api(init, announcement, seeded, posted);
};
