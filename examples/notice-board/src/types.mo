/// What a notice board holds and what it is set up with.

module {
  /// The init argument. Both fields are customizations: whoever deploys the
  /// bundle is asked for them, and the answers are substituted into the
  /// `init_args` the manifest declares before the canister is installed.
  public type Init = {
    /// What the board is called.
    title : Text;
    /// How many notes it holds at most.
    capacity : Nat32;
  };

  public type Note = {
    author : Text;
    text : Text;
  };

  /// Everything the board was customized with, as it is running now.
  public type Config = {
    title : Text;
    capacity : Nat32;
    /// The `ANNOUNCEMENT` environment variable, when it is set and not empty.
    announcement : ?Text;
  };

  public type Board = {
    config : Config;
    notes : [Note];
  };
};
