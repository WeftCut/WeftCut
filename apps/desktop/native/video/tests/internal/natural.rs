use super::{Clock, Natural};

#[test]
fn subtraction_rejects_unconsumed_high_limbs_even_without_a_borrow() {
    let low = Natural(vec![7]);
    let larger = Natural(vec![3, 1]);
    assert!(low.minus(&larger).is_err());
}

#[test]
fn wide_division_floors_both_sides_of_an_exact_quotient_in_each_limb() {
    let radix = 1u128 << 64;
    let natural = |n: u128| Natural::trimmed(vec![n as u64, (n >> 64) as u64]);
    for (quotient, divisor) in [
        (2, radix + 1),
        (radix / 3 + 1, 3),
        (radix, 3),
        (3 * radix + 7, 3),
    ] {
        let start = quotient * divisor - 1;
        let clock = Clock {
            origin: natural(start),
            den: natural(divisor),
            ..Clock::root()
        };
        for us in [0, 1] {
            let expected = (start + us as u128) / divisor;
            assert_eq!(clock.whole(us), expected, "quotient {quotient}, time {us}");
        }
    }
}
