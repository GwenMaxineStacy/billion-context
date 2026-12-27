# Conversation continuity

A conversation can span several requests. A local reply and a record of everything the client sent describe different facts about that conversation.

## Language

**Transcript**

The ordered record of messages available to reconstruct a conversation, including the originals covered by a **Compression block**.

**Compression block**

A summary linked to the messages it covers. A later message only belongs to the block if the block explicitly covers it.

**Compaction handoff**

A summary carried into later turns after compaction. It covers only the material summarized.

**Continuation checkpoint**

The information retained for resuming from a specific response. It includes the response output and either the preceding input or a verified way to reconstruct that input.

**Transcript anchor**

Evidence connecting a **Continuation checkpoint** to the end of the corresponding input in the **Transcript**. A **Compaction handoff** alone does not establish that connection.

**Full replay**

A client request that supplies the conversation needed to continue when a **Continuation checkpoint** cannot reconstruct it.
