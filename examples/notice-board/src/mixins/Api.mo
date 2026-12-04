/// The board's interface.
///
/// The three places a customization reaches a canister each show up here:
/// `init` is the init argument, `announcement` came from an environment
/// variable, and `seed` is what the bundle's sync step calls once it has read
/// the first two back through `config`.

import Array "mo:core/Array";
import List "mo:core/List";
import Nat32 "mo:core/Nat32";
import Principal "mo:core/Principal";
import Runtime "mo:core/Runtime";
import Types "../types";

mixin (
  init : Types.Init,
  announcement : ?Text,
  seeded : List.List<Types.Note>,
  posted : List.List<Types.Note>,
) {
  /// What the board was customized with.
  public query func config() : async Types.Config {
    { title = init.title; capacity = init.capacity; announcement };
  };

  /// The board as a visitor sees it: the seeded notes, then the posted ones.
  public query func show() : async Types.Board {
    {
      config = { title = init.title; capacity = init.capacity; announcement };
      notes = seeded.toArray().concat(posted.toArray());
    };
  };

  /// Replaces the notes the board starts with. For the canister's controllers,
  /// which is who the sync step runs as; it sends as many notes as the
  /// customized capacity leaves room for.
  public shared ({ caller }) func seed(notes : [Types.Note]) : async () {
    if (not caller.isController()) {
      Runtime.trap("only a controller may seed the board");
    };
    if (notes.size() + posted.size() > init.capacity.toNat()) {
      Runtime.trap("the board holds " # init.capacity.toText() # " notes at most");
    };
    seeded.clear();
    for (note in notes.values()) {
      seeded.add(note);
    };
  };

  /// Pins a note to the board, until it is full.
  public shared ({ caller }) func post(text : Text) : async Bool {
    if (seeded.size() + posted.size() >= init.capacity.toNat()) {
      return false;
    };
    posted.add({ author = caller.toText(); text });
    true;
  };
};
