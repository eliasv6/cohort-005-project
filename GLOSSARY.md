# Cadence

Cadence sells video courses to students. This glossary covers the language around buying, taking and refunding courses.

## Language

### People

**Student**:
Someone who takes courses on Cadence.
_Avoid_: Learner, User

**Instructor**:
A person who builds and owns courses, and sees the Students enrolled on them.
_Avoid_: Teacher, Author, Creator

**Platform Admin**:
A member of Cadence staff who runs the platform. Only a Platform Admin decides Refund Requests.
_Avoid_: Admin (on its own), the team, Staff

**Team Admin**:
A Student who buys and manages a Team Licence. A Team Admin has no say over Refund Requests.
_Avoid_: Admin (on its own)

### Enrollment

**Enrollment**:
A Student's place on a course, which lets them take it. A Student has at most one Enrollment per course, whether it came from an Individual Purchase or a Claimed Seat. Someone who has lost theirs is a Student with no Enrollment on that course.
_Avoid_: Place on a course, Access, Lapsed

**Progress**:
The share of a course's lessons a Student has marked complete, out of the lessons the course has now. It drops when lessons are added.
_Avoid_: Completion rate, Watched (for lessons completed)

**Completed**:
An Enrollment whose Progress has reached 100% at least once. It stays Completed even if lessons are added later.
_Avoid_: Finished, Done

**Watched**:
Seconds of video a Student has actually played in a course: the furthest point reached in each lesson, added up. Not lessons opened.
_Avoid_: Viewed, Progress

### Purchases

**Purchase**:
A single payment for a course. It is either an Individual Purchase or a Team Licence.
_Avoid_: Order, Transaction

**Individual Purchase**:
A Purchase a Student makes for themselves. It gives the buyer an Enrollment.

**Team Licence**:
A Purchase a Team Admin makes for others. It grants Seats, not an Enrollment; the buyer can't take the course through it.
_Avoid_: Team purchase, Bulk purchase

**Seat**:
One place on a Team Licence that a Student can claim to get an Enrollment.
_Avoid_: Coupon, Code, Voucher

**Unclaimed Seat**:
A Seat no Student has claimed yet.

**Claimed Seat**:
A Seat a Student has claimed. It belongs to that Student, so a Team Licence with any Claimed Seat can't be refunded.

### Refunds

**Refund Request**:
The buyer's ask, with their reason, to get back what they paid for one specific Purchase. A Platform Admin approves or declines it. One Purchase can have several Refund Requests over time, but only one can be undecided at once.
_Avoid_: Refund (for the ask itself), Cancellation, Reversal, Chargeback

**Open Refund Request**:
A Refund Request no Platform Admin has decided yet. The buyer keeps their Enrollment while it is open, and a Team Licence's Unclaimed Seats can't be claimed.
_Avoid_: Pending, Requested, Awaiting review

**Approved Refund Request**:
A Refund Request a Platform Admin has accepted. Approving it ends what the Purchase granted (the buyer's Enrollment for an Individual Purchase; its Unclaimed Seats, which can then never be claimed, for a Team Licence) and leads to a Refund.

**Declined Refund Request**:
A Refund Request a Platform Admin has turned down. Nothing the Purchase granted is lost, it has no Refund, and the buyer may raise a new Refund Request.

**Refund**:
The money returned to the buyer after their Refund Request is approved. It is always the full amount they paid. A declined Refund Request has no Refund.
_Avoid_: Reversal, Chargeback, Cancellation

**Pending Refund**:
A Refund whose Refund Request has been approved, where the money hasn't been confirmed as sent yet.
_Avoid_: Pending (for a Refund Request awaiting review)

**Issued Refund**:
A Refund where the money has been confirmed as sent back to the buyer.
_Avoid_: Completed, Paid out

**Failed Refund**:
A Refund where the money couldn't be sent. The Refund Request stays approved, because the decision hasn't changed.

**Watch Limit**:
The amount of Watched time on a course past which a Student can no longer get a Refund, because they've had the course.
_Avoid_: Watch cap, Viewing threshold

### Discussion

**Question**:
A top-level comment a Student or Instructor posts on a lesson. It is answered once it has a live Answer.
_Avoid_: Comment (for the top-level post), Thread, Post

**Reply**:
A comment posted under a Question. Replies are one level deep: there are no replies to Replies.
_Avoid_: Response, Sub-comment

**Answer**:
A Reply by the course's Instructor or a Platform Admin.
_Avoid_: Instructor reply, Staff reply

### Notifications

**Notification**:
A message on Cadence to one Student or Instructor about something that concerns them. Nobody gets a Notification about their own action.
_Avoid_: Alert, Message, Ping

**Inbox**:
The place in Cadence where a Student or Instructor reads all of their Notifications.
_Avoid_: Feed, Notification center, Activity

**Unread**:
A Notification its recipient has not yet opened or marked read.
_Avoid_: New

**Unseen**:
A Notification that arrived since its recipient last opened their Inbox. A Notification can be seen but still Unread.
_Avoid_: New, Fresh

**Course Activity**:
A Notification to an Instructor that adds up the new Enrollments, ratings and Completions on one of their courses since they last read it. Once read, the next one starts afresh.
_Avoid_: Digest, Course summary, Activity (on its own)

**Announcement**:
An Instructor's message to the Students enrolled on their course, telling them about lessons that are new or changed. Each one becomes one Notification per Student.
_Avoid_: Broadcast, Update, Post

**Mute**:
A Student's or Instructor's choice to stop getting a group of Notifications from now on. Progress Notifications can also be muted for a single course. A decided Refund Request can't be muted.
_Avoid_: Unsubscribe, Opt out, Snooze
