## Unreleased — Network profiles: hidden disagreements now read as conflicting (#514)

- Two sources that disagreed inside a nested value, such as a 0-second and a 2-day upgrade delay, read as agreeing. They now read `conflicting`, which withholds the profile and everything that depends on it.
- One source giving two values for the same date was settled by arrival order. It is now `conflicting`.
- In the research draft, two sources giving the same nested value with its keys in another order read as conflicting. They now agree.
- An independent Python oracle checks factor states, dimensions, profiles and the inheritance rule on fixed and seeded random synthetic cases.
- Network profiles are not published, so no public answer changes.
